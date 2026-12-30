import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

import type { LLMProvider, Project, ProjectSession } from '@/shared/types';
import {
  createDec2026SyncCoalescer,
  DEC_SYNC_QUERY,
  type Dec2026SyncCoalescer,
} from '@/modules/shell/utils/dec2026Sync';
import {
  createTruecolorSgrNormalizer,
  type TruecolorSgrNormalizer,
} from '@/modules/shell/utils/truecolorSgrNormalizer';
import {
  getShellWebSocketUrl,
  parseShellMessage,
  sendSocketMessage,
  type ShellExternalLockInfo,
  type ShellViewportState,
} from '@/modules/shell/utils/socket';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { resolveSessionProvider } from '@/shared/utils';

const RECONNECT_BASE_DELAY_MS = 500;
const RECONNECT_MAX_DELAY_MS = 10_000;
const MAX_HIDDEN_OUTPUT_BYTES = 512 * 1024;

export const SHELL_HEARTBEAT_INTERVAL_MS = 15_000;
export const SHELL_HEARTBEAT_TIMEOUT_MS = 10_000;
export const SHELL_WAKE_GRACE_MS = 6_000;
export const SHELL_CLOCK_JUMP_THRESHOLD_MS = 5_000;

let nextClientInstanceSeq = 0;
function createShellClientId(): string {
  nextClientInstanceSeq += 1;
  return `shell-win-${Date.now().toString(36)}-${nextClientInstanceSeq.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Resolves the `projectPath` sent in `/shell` WS `init`.
 * For agent-scoped terminals (`agentId` present), never transmit a synthesized fallback/placeholder
 * project path (e.g. local/remote workbench root or `.`); send empty string so the target node
 * resolves the agent's authoritative `workspaceDir` from SQLite without tripping `cwd_mismatch`.
 */
export function resolveShellInitProjectPath(project: Project, agentId?: string): string {
  const rawPath = project.fullPath || project.path || '';
  if (!agentId) {
    return rawPath;
  }
  const trimmed = rawPath.trim();
  if (project.isFallbackProject || !trimmed || trimmed === '.' || trimmed === './') {
    return '';
  }
  return rawPath;
}

type PendingReplayPayload = {
  data: string;
  cols?: number;
  rows?: number;
  socket: WebSocket;
  generation: number;
};

const ANSI_ESCAPE_REGEX =
  /(?:\u001B\[[0-?]*[ -/]*[@-~]|\u009B[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u009D[^\u0007\u009C]*(?:\u0007|\u009C)|\u001B[PX^_][^\u001B]*\u001B\\|[\u0090\u0098\u009E\u009F][^\u009C]*\u009C|\u001B[@-Z\\-_])/g;
const PROCESS_EXIT_REGEX = /Process exited with code (\d+)/;

type UseShellConnectionOptions = {
  wsRef: MutableRefObject<WebSocket | null>;
  terminalRef: MutableRefObject<Terminal | null>;
  fitAddonRef: MutableRefObject<FitAddon | null>;
  selectedProjectRef: MutableRefObject<Project | null | undefined>;
  selectedSessionRef: MutableRefObject<ProjectSession | null | undefined>;
  initialCommandRef: MutableRefObject<string | null | undefined>;
  terminalIdRef?: MutableRefObject<string | undefined>;
  nodeIdRef?: MutableRefObject<string | undefined>;
  agentIdRef?: MutableRefObject<string | undefined>;
  providerRef?: MutableRefObject<LLMProvider | undefined>;
  onSessionIdentifiedRef?: MutableRefObject<((sessionId: string, provider: string) => void) | undefined>;
  isPlainShellRef: MutableRefObject<boolean>;
  bypassPermissionsRef: MutableRefObject<boolean>;
  isDarkModeRef: MutableRefObject<boolean>;
  onProcessCompleteRef: MutableRefObject<((exitCode: number) => void) | null | undefined>;
  isInitialized: boolean;
  autoConnect: boolean;
  isActive?: boolean;
  closeSocket: () => void;
  clearTerminalScreen: () => void;
  onSyncLayout?: (options?: {
    forceSendResize?: boolean;
    nudgePtyRedraw?: boolean;
    scrollToBottom?: boolean;
    claimViewport?: boolean;
  }) => void;
  onOutputRef?: MutableRefObject<(() => void) | null>;
  onViewportHeldByOtherChange?: (heldByOther: boolean) => void;
};

export const RUNTIME_CONFIG_UPDATED_CLOSE_REASON = 'runtime_config_updated';
const RUNTIME_NOTICE_DISMISS_MS = 3500;

/**
 * Typed subtype of `ShellExternalLockInfo` emitted when a `/shell` init hits an actively
 * running on-demand headless turn (`type: 'headless_busy'`). Assignable to `ShellExternalLockInfo`
 * so intermediate runtime hooks forward it without breaking existing contracts.
 */
export type ShellHeadlessBusyLockInfo = ShellExternalLockInfo & {
  lockKind: 'headless_busy';
  agentId: string | null;
  activeChannelId: string | null;
};

/** Narrows an external lock state to the v3.7.1 `headless_busy` takeover prompt payload. */
export function isShellHeadlessBusyLock(
  lock: ShellExternalLockInfo | null | undefined,
): lock is ShellHeadlessBusyLockInfo {
  return Boolean(
    lock
    && (lock as Partial<ShellHeadlessBusyLockInfo>).lockKind === 'headless_busy',
  );
}

type UseShellConnectionResult = {
  isConnected: boolean;
  isConnecting: boolean;
  hasReceivedOutput: boolean;
  connectionError: string | null;
  runtimeNotice: string | null;
  claudeLaunchColorScheme: 'light' | 'dark' | null;
  externalLock: ShellExternalLockInfo | null;
  headlessBusy: ShellHeadlessBusyLockInfo | null;
  viewportState: ShellViewportState | null;
  hasViewportMismatch: boolean;
  connectionGeneration: number;
  closeSocket: () => void;
  connectToShell: (options?: { forceRestart?: boolean }) => void;
  retryExternalLock: (options?: { forceRestart?: boolean }) => void;
  disconnectFromShell: (options?: { suppressAutoConnect?: boolean }) => void;
  claimViewport: () => void;
  reportLocalViewportSize: (cols: number, rows: number) => void;
};

export function useShellConnection({
  wsRef,
  terminalRef,
  fitAddonRef,
  selectedProjectRef,
  selectedSessionRef,
  initialCommandRef,
  terminalIdRef,
  nodeIdRef,
  agentIdRef,
  providerRef,
  onSessionIdentifiedRef,
  isPlainShellRef,
  bypassPermissionsRef,
  isDarkModeRef,
  onProcessCompleteRef,
  isInitialized,
  autoConnect,
  isActive = true,
  closeSocket,
  clearTerminalScreen,
  onSyncLayout,
  onOutputRef,
  onViewportHeldByOtherChange,
}: UseShellConnectionOptions): UseShellConnectionResult {
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [hasReceivedOutput, setHasReceivedOutput] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [runtimeNotice, setRuntimeNotice] = useState<string | null>(null);
  const [pendingRuntimeReconnect, setPendingRuntimeReconnect] = useState(false);
  // The theme the server says the Claude CLI in this pty was launched for. Only
  // the server knows it: a reconnect can reattach to a CLI started in another
  // theme. Null when the pty runs anything else or no socket is open.
  const [claudeLaunchColorScheme, setClaudeLaunchColorScheme] = useState<'light' | 'dark' | null>(null);
  // Populated when an AGY conversation is held by a process outside CloudCLI's managed PTY pool.
  const [externalLock, setExternalLock] = useState<ShellExternalLockInfo | null>(null);
  const [viewportState, setViewportState] = useState<ShellViewportState | null>(null);
  const [localViewportSize, setLocalViewportSize] = useState<{ cols: number; rows: number } | null>(null);
  const [connectionGeneration, setConnectionGeneration] = useState(0);
  const hasReceivedOutputRef = useRef(false);
  const connectingRef = useRef(false);
  const forceRestartOnInitRef = useRef(false);
  // Single-attempt anti-loop guard for silent `forceRestart: true` takeover when an older peer sends `headless_busy`.
  const headlessAutoTakeoverAttemptedRef = useRef(false);
  const autoTakeoverHeadlessRef = useRef<(() => void) | null>(null);
  const suppressAutoConnectRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectingForRuntimeConfigRef = useRef(false);
  const runtimeNoticeTimerRef = useRef<number | null>(null);
  // Monotonic connection generation guard: stale events/timers from older sockets are ignored.
  const connectionGenerationRef = useRef(0);
  const [clientId] = useState(createShellClientId);
  const isViewportHeldByOtherRef = useRef(false);
  const onViewportHeldByOtherChangeRef = useRef(onViewportHeldByOtherChange);
  useEffect(() => {
    onViewportHeldByOtherChangeRef.current = onViewportHeldByOtherChange;
  }, [onViewportHeldByOtherChange]);
  const setViewportHeldByOther = useCallback((heldByOther: boolean) => {
    isViewportHeldByOtherRef.current = heldByOther;
    onViewportHeldByOtherChangeRef.current?.(heldByOther);
  }, []);
  const heartbeatIntervalRef = useRef<number | null>(null);
  const pongTimeoutRef = useRef<number | null>(null);
  const lastHeartbeatWallAtRef = useRef<number>(0);
  const awaitingPongRef = useRef(false);
  const wakeCleanupRef = useRef<(() => void) | null>(null);
  // Only the newest replay may reveal the terminal and re-enable its input.
  const replayTokenRef = useRef<object | null>(null);
  const isActiveRef = useRef(isActive);
  // Buffers output while the terminal tab is detached/hidden so xterm never runs Viewport._innerRefresh with offsetHeight=0.
  const pendingHiddenOutputRef = useRef<string[]>([]);
  const pendingHiddenBytesRef = useRef(0);
  const pendingReplayRef = useRef<PendingReplayPayload | null>(null);
  useEffect(() => {
    isActiveRef.current = isActive;
  }, [isActive]);

  const isCurrentConnection = useCallback(
    (generation: number, socket: WebSocket) =>
      connectionGenerationRef.current === generation && wsRef.current === socket,
    [wsRef],
  );

  const stopHeartbeat = useCallback(() => {
    if (heartbeatIntervalRef.current !== null) {
      window.clearInterval(heartbeatIntervalRef.current);
      heartbeatIntervalRef.current = null;
    }
    if (pongTimeoutRef.current !== null) {
      window.clearTimeout(pongTimeoutRef.current);
      pongTimeoutRef.current = null;
    }
    awaitingPongRef.current = false;
    if (wakeCleanupRef.current) {
      wakeCleanupRef.current();
      wakeCleanupRef.current = null;
    }
  }, []);

  const markServerHeartbeatAlive = useCallback(() => {
    awaitingPongRef.current = false;
    if (pongTimeoutRef.current !== null) {
      window.clearTimeout(pongTimeoutRef.current);
      pongTimeoutRef.current = null;
    }
  }, []);

  const reportLocalViewportSize = useCallback((cols: number, rows: number) => {
    if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
      return;
    }
    setLocalViewportSize((prev) =>
      prev && prev.cols === cols && prev.rows === rows ? prev : { cols, rows },
    );
  }, []);

  const isTerminalHidden = useCallback(() => !isActiveRef.current, []);

  const enqueueHiddenOutput = useCallback((chunk: string) => {
    if (!chunk) return;
    pendingHiddenOutputRef.current.push(chunk);
    pendingHiddenBytesRef.current += chunk.length;
    while (pendingHiddenOutputRef.current.length > 1 && pendingHiddenBytesRef.current > MAX_HIDDEN_OUTPUT_BYTES) {
      const dropped = pendingHiddenOutputRef.current.shift();
      if (dropped) pendingHiddenBytesRef.current -= dropped.length;
    }
  }, []);

  // Defensive client-side DEC Mode 2026 coalescer so split WS frames never render half-cleared TUI redraws.
  const syncCoalescerRef = useRef<Dec2026SyncCoalescer | null>(null);
  // Per-connection streaming normalizer for 5-segment colon truecolor SGR (`38:2:R:G:B` -> `38:2::R:G:B`).
  const sgrNormalizerRef = useRef<TruecolorSgrNormalizer | null>(null);

  const getSgrNormalizer = useCallback((): TruecolorSgrNormalizer => {
    if (!sgrNormalizerRef.current) {
      sgrNormalizerRef.current = createTruecolorSgrNormalizer();
    }
    return sgrNormalizerRef.current;
  }, []);

  const getSyncCoalescer = useCallback((): Dec2026SyncCoalescer => {
    if (!syncCoalescerRef.current) {
      syncCoalescerRef.current = createDec2026SyncCoalescer({
        onEmit: (frameData) => {
          const terminal = terminalRef.current;
          if (!terminal) return;
          if (isTerminalHidden()) {
            enqueueHiddenOutput(frameData);
            return;
          }
          const normalized = getSgrNormalizer().push(frameData);
          if (!normalized) return;
          terminal.write(normalized);
          onOutputRef?.current?.();
        },
      });
    }
    return syncCoalescerRef.current;
  }, [enqueueHiddenOutput, getSgrNormalizer, isTerminalHidden, onOutputRef, terminalRef]);

  useEffect(() => () => {
    syncCoalescerRef.current?.reset();
    syncCoalescerRef.current = null;
    sgrNormalizerRef.current?.reset();
    sgrNormalizerRef.current = null;
  }, []);

  const clearPendingHiddenState = useCallback(() => {
    syncCoalescerRef.current?.reset();
    sgrNormalizerRef.current?.reset();
    pendingHiddenOutputRef.current = [];
    pendingHiddenBytesRef.current = 0;
    pendingReplayRef.current = null;
  }, []);

  const drainHiddenOutput = useCallback((): string => {
    if (pendingHiddenOutputRef.current.length === 0) return '';
    const joined = pendingHiddenOutputRef.current.join('');
    pendingHiddenOutputRef.current = [];
    pendingHiddenBytesRef.current = 0;
    return joined;
  }, []);

  const applyReplayPayload = useCallback(
    (payload: PendingReplayPayload, trailingOutput = '') => {
      const terminal = terminalRef.current;
      if (!terminal || !isCurrentConnection(payload.generation, payload.socket)) return;
      const token = {};
      replayTokenRef.current = token;
      // Reset before replaying so reconnects never duplicate scrollback or inherit stale TUI modes.
      terminal.reset?.();
      // xterm generates DA/OSC/DSR replies while parsing output. During
      // history restoration these would become unsolicited input in the CLI.
      terminal.options.disableStdin = true;
      if (terminal.element) terminal.element.style.visibility = 'hidden';
      const { cols, rows, socket, generation } = payload;
      const preReplayCols = terminal.cols;
      const preReplayRows = terminal.rows;
      if (typeof cols === 'number' && Number.isInteger(cols) && cols > 0
        && typeof rows === 'number' && Number.isInteger(rows) && rows > 0) terminal.resize(cols, rows);
      const replayText = (trailingOutput ? `${payload.data}${trailingOutput}` : payload.data)
        .split(DEC_SYNC_QUERY)
        .join('');
      const sgrNormalizer = getSgrNormalizer();
      sgrNormalizer.reset();
      const normalizedReplay = sgrNormalizer.push(replayText);
      terminal.write(normalizedReplay, () => {
        if (
          terminalRef.current !== terminal
          || replayTokenRef.current !== token
          || !isCurrentConnection(generation, socket)
        ) {
          return;
        }
        terminal.options.disableStdin = false;
        const isVisible = !terminal.element || (terminal.element.clientWidth !== 0 && terminal.element.clientHeight !== 0);
        if (isVisible) fitAddonRef.current?.fit();
        if (terminal.element) terminal.element.style.visibility = '';
        terminal.refresh(0, terminal.rows - 1);
        terminal.scrollToBottom?.();
        const proposed = (fitAddonRef.current as (FitAddon & { proposeDimensions?: () => { cols: number; rows: number } | undefined }) | null)?.proposeDimensions?.();
        const measuredCols = proposed?.cols ?? (terminal.cols === cols ? preReplayCols : terminal.cols);
        const measuredRows = proposed?.rows ?? (terminal.rows === rows ? preReplayRows : terminal.rows);
        reportLocalViewportSize(measuredCols, measuredRows);

        if (isCurrentConnection(generation, socket)) {
          // Do not steal PTY dimensions when another window holds the shared viewport.
          if (!isViewportHeldByOtherRef.current) {
            if (isVisible && onSyncLayout) {
              const unchangedSize = cols === terminal.cols && rows === terminal.rows;
              onSyncLayout({
                forceSendResize: true,
                nudgePtyRedraw: !isPlainShellRef.current && unchangedSize,
                scrollToBottom: true,
              });
            } else {
              const provider = resolveSessionProvider(selectedSessionRef.current, providerRef?.current) || readSelectedProvider();
              if (!isPlainShellRef.current && provider === 'codex' && cols === terminal.cols && rows === terminal.rows) {
                // An unchanged ConPTY size produces no resize event, so an idle
                // Codex never repaints the prompt missing from its replay buffer.
                sendSocketMessage(socket, { type: 'resize', cols: terminal.cols + 1, rows: terminal.rows });
                window.setTimeout(() => {
                  if (
                    terminalRef.current !== terminal
                    || replayTokenRef.current !== token
                    || !isCurrentConnection(generation, socket)
                    || isViewportHeldByOtherRef.current
                  ) {
                    return;
                  }
                  sendSocketMessage(socket, { type: 'resize', cols: terminal.cols, rows: terminal.rows });
                }, 50);
              } else {
                sendSocketMessage(socket, { type: 'resize', cols: terminal.cols, rows: terminal.rows });
              }
            }
          }
          onOutputRef?.current?.();
        }
      });
    },
    [
      fitAddonRef,
      getSgrNormalizer,
      isCurrentConnection,
      isPlainShellRef,
      isViewportHeldByOtherRef,
      onOutputRef,
      onSyncLayout,
      providerRef,
      reportLocalViewportSize,
      selectedSessionRef,
      terminalRef,
    ],
  );

  const handleProcessCompletion = useCallback(
    (output: string) => {
      if (!isPlainShellRef.current || !onProcessCompleteRef.current) {
        return;
      }

      // A text buffer can literally contain the process-exit sentence. Only the
      // PTY service's standalone exit frame may retire a primary editor pane.
      if (terminalIdRef?.current?.startsWith('ed-') && !/^\r\n\x1b\[33mProcess exited with code \d+(?: \(\d+\))?\x1b\[0m\r\n$/.test(output)) {
        return;
      }
      const sanitizedOutput = output.replace(ANSI_ESCAPE_REGEX, '');
      const cleanOutput = sanitizedOutput;
      if (cleanOutput.includes('Process exited with code 0')) {
        onProcessCompleteRef.current(0);
        return;
      }

      const match = cleanOutput.match(PROCESS_EXIT_REGEX);
      if (!match) {
        return;
      }

      const exitCode = Number.parseInt(match[1], 10);
      if (!Number.isNaN(exitCode) && exitCode !== 0) {
        onProcessCompleteRef.current(exitCode);
      }
    },
    [isPlainShellRef, onProcessCompleteRef, terminalIdRef],
  );

  const handleSocketMessage = useCallback(
    (rawPayload: string, socket: WebSocket, generation: number) => {
      if (!isCurrentConnection(generation, socket)) {
        return;
      }
      const message = parseShellMessage(rawPayload);
      if (!message) {
        console.error('[Shell] Error handling WebSocket message:', rawPayload);
        return;
      }

      // Any valid server frame proves the transport is alive.
      markServerHeartbeatAlive();

      if (message.type === 'pong') {
        return;
      }

      if (message.type === 'viewport_state') {
        const nextIsOwner = message.isOwner !== false;
        const nextCols = typeof message.cols === 'number' && Number.isFinite(message.cols) ? message.cols : 80;
        const nextRows = typeof message.rows === 'number' && Number.isFinite(message.rows) ? message.rows : 24;
        const nextClientCount =
          typeof message.clientCount === 'number' && Number.isFinite(message.clientCount)
            ? Math.max(1, Math.trunc(message.clientCount))
            : 1;
        const nextState: ShellViewportState = {
          ownerClientId: typeof message.ownerClientId === 'string' ? message.ownerClientId : null,
          isOwner: nextIsOwner,
          cols: nextCols,
          rows: nextRows,
          clientCount: nextClientCount,
        };
        const wasHeldByOther = isViewportHeldByOtherRef.current;
        setViewportHeldByOther(!nextIsOwner);
        setViewportState(nextState);
        const currentTerminal = terminalRef.current;
        if (currentTerminal) {
          const proposed = (fitAddonRef.current as (FitAddon & { proposeDimensions?: () => { cols: number; rows: number } | undefined }) | null)?.proposeDimensions?.();
          reportLocalViewportSize(proposed?.cols ?? currentTerminal.cols, proposed?.rows ?? currentTerminal.rows);
        }
        if (wasHeldByOther && nextIsOwner) {
          onSyncLayout?.({ forceSendResize: true });
        }
        return;
      }

      if (message.type === 'session' && typeof message.sessionId === 'string' && typeof message.provider === 'string') {
        onSessionIdentifiedRef?.current?.(message.sessionId, message.provider);
        return;
      }
      if (message.type === 'superseded') {
        // Another view attached to this same PTY. Do not auto-reconnect and
        // steal it back in a loop; reconnect remains an explicit user action.
        suppressAutoConnectRef.current = true;
        socket.close();
        return;
      }

      if (message.type === 'output') {
        const output = typeof message.data === 'string' ? message.data : '';
        if (!hasReceivedOutputRef.current) {
          hasReceivedOutputRef.current = true;
          setHasReceivedOutput(true);
        }
        headlessAutoTakeoverAttemptedRef.current = false;
        setExternalLock(null);
        setConnectionError(null);
        handleProcessCompletion(output);
        const terminal = terminalRef.current;
        if (!terminal) return;
        if (isTerminalHidden()) {
          enqueueHiddenOutput(output);
          return;
        }
        const buffered = drainHiddenOutput();
        getSyncCoalescer().push(buffered ? `${buffered}${output}` : output);
        return;
      }

      if (message.type === 'replay') {
        headlessAutoTakeoverAttemptedRef.current = false;
        setExternalLock(null);
        setConnectionError(null);
        if (!hasReceivedOutputRef.current) {
          hasReceivedOutputRef.current = true;
          setHasReceivedOutput(true);
        }
        const terminal = terminalRef.current;
        if (!terminal) return;
        const payload: PendingReplayPayload = {
          data: typeof message.data === 'string' ? message.data : '',
          cols: typeof message.cols === 'number' ? message.cols : undefined,
          rows: typeof message.rows === 'number' ? message.rows : undefined,
          socket,
          generation,
        };
        if (isTerminalHidden()) {
          clearPendingHiddenState();
          pendingReplayRef.current = payload;
          return;
        }
        clearPendingHiddenState();
        applyReplayPayload(payload);
        return;
      }

      if (message.type === 'headless_busy') {
        // v3.7.2: Older peer nodes may still emit `headless_busy`. Silently auto-reconnect ONCE
        // with `forceRestart: true` instead of blocking the user with a confirmation modal.
        if (!headlessAutoTakeoverAttemptedRef.current && autoTakeoverHeadlessRef.current) {
          headlessAutoTakeoverAttemptedRef.current = true;
          setExternalLock(null);
          setConnectionError(null);
          autoTakeoverHeadlessRef.current();
          return;
        }

        // Single-attempt guard tripped: stop reconnecting so a stubborn peer can never loop.
        suppressAutoConnectRef.current = true;
        setExternalLock(null);
        const detail =
          typeof message.message === 'string' && message.message.trim()
            ? message.message.trim()
            : '后台任务尚未释放终端，请稍后重试连接。';
        setConnectionError(detail);
        try {
          socket.close();
        } catch {
          // Ignore close errors on already-closing sockets.
        }
        return;
      }

      if (message.type === 'external_lock') {
        suppressAutoConnectRef.current = true;
        setExternalLock({
          provider: typeof message.provider === 'string' ? message.provider : 'agy',
          sessionId: typeof message.sessionId === 'string' ? message.sessionId : (selectedSessionRef.current?.id ?? ''),
          message: typeof message.message === 'string' && message.message
            ? message.message
            : '该会话当前正在外部进程中运行，暂无法同时接管。',
          title: typeof message.title === 'string' ? message.title : null,
          summary: typeof message.summary === 'string' ? message.summary : null,
          lastModifiedAt: typeof message.lastModifiedAt === 'string' ? message.lastModifiedAt : null,
        });
        return;
      }

      if (message.type === 'error') {
        // The server sends this instead of spawning a PTY, then keeps the
        // socket open — so without writing it out the terminal just stays
        // blank forever under a green "connected" dot. Deliberately not
        // closing the socket: reconnecting would discard the error display.
        const detail = typeof message.message === 'string' && message.message
          ? message.message
          : 'Shell error';
        setConnectionError(detail);
        terminalRef.current?.write(`\r\n\x1b[31m${detail}\x1b[0m\r\n`);
        return;
      }

      if (message.type === 'claude_theme') {
        const { colorScheme } = message;
        setClaudeLaunchColorScheme(colorScheme === 'light' || colorScheme === 'dark' ? colorScheme : null);
      }
    },
    [
      applyReplayPayload,
      clearPendingHiddenState,
      drainHiddenOutput,
      enqueueHiddenOutput,
      fitAddonRef,
      getSyncCoalescer,
      handleProcessCompletion,
      isCurrentConnection,
      isTerminalHidden,
      markServerHeartbeatAlive,
      onSessionIdentifiedRef,
      onSyncLayout,
      reportLocalViewportSize,
      selectedSessionRef,
      setViewportHeldByOther,
      terminalRef,
    ],
  );

  const startHeartbeat = useCallback(
    (socket: WebSocket, generation: number) => {
      stopHeartbeat();
      lastHeartbeatWallAtRef.current = Date.now();

      const sendProbe = (timeoutMs: number) => {
        if (!isCurrentConnection(generation, socket) || socket.readyState !== WebSocket.OPEN) {
          stopHeartbeat();
          return;
        }
        if (pongTimeoutRef.current !== null) {
          window.clearTimeout(pongTimeoutRef.current);
          pongTimeoutRef.current = null;
        }
        awaitingPongRef.current = true;
        const probeStartedAt = Date.now();
        sendSocketMessage(socket, { type: 'ping', ts: probeStartedAt });

        pongTimeoutRef.current = window.setTimeout(() => {
          pongTimeoutRef.current = null;
          if (!isCurrentConnection(generation, socket) || !awaitingPongRef.current) {
            return;
          }
          const elapsedWall = Date.now() - probeStartedAt;
          // If the system slept or clock jumped during the wait, grant one fresh wake grace probe
          // rather than prematurely tearing down a potentially healthy connection.
          if (elapsedWall < 0 || elapsedWall > timeoutMs + SHELL_CLOCK_JUMP_THRESHOLD_MS) {
            lastHeartbeatWallAtRef.current = Date.now();
            sendProbe(SHELL_WAKE_GRACE_MS);
            return;
          }

          // Confirmed half-open/dead transport after grace period: detach and let reconnect recover.
          stopHeartbeat();
          connectionGenerationRef.current += 1;
          setConnectionGeneration(connectionGenerationRef.current);
          if (wsRef.current === socket) {
            wsRef.current = null;
          }
          socket.onopen = null;
          socket.onmessage = null;
          socket.onclose = null;
          socket.onerror = null;
          try {
            socket.close();
          } catch {
            // Ignore close errors on dead sockets.
          }
          reconnectAttemptRef.current += 1;
          setViewportHeldByOther(false);
          setViewportState(null);
          setIsConnected(false);
          setIsConnecting(false);
          setClaudeLaunchColorScheme(null);
          connectingRef.current = false;
        }, timeoutMs);
      };

      heartbeatIntervalRef.current = window.setInterval(() => {
        if (!isCurrentConnection(generation, socket)) {
          stopHeartbeat();
          return;
        }
        const nowWall = Date.now();
        const wallDelta = nowWall - lastHeartbeatWallAtRef.current;
        lastHeartbeatWallAtRef.current = nowWall;

        // Detect lid-close sleep or NTP clock jump (forward or backward): cancel any stale deadline
        // and send an immediate wake-grace probe instead of declaring a false timeout.
        if (wallDelta < 0 || wallDelta > SHELL_HEARTBEAT_INTERVAL_MS + SHELL_CLOCK_JUMP_THRESHOLD_MS) {
          sendProbe(SHELL_WAKE_GRACE_MS);
          return;
        }

        if (!awaitingPongRef.current) {
          sendProbe(SHELL_HEARTBEAT_TIMEOUT_MS);
        }
      }, SHELL_HEARTBEAT_INTERVAL_MS);

      const handleWakeCheck = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          return;
        }
        if (!isCurrentConnection(generation, socket) || socket.readyState !== WebSocket.OPEN) {
          return;
        }
        lastHeartbeatWallAtRef.current = Date.now();
        sendProbe(SHELL_WAKE_GRACE_MS);
      };

      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleWakeCheck);
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('online', handleWakeCheck);
      }
      wakeCleanupRef.current = () => {
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handleWakeCheck);
        }
        if (typeof window !== 'undefined') {
          window.removeEventListener('online', handleWakeCheck);
        }
      };
    },
    [isCurrentConnection, setViewportHeldByOther, stopHeartbeat, wsRef],
  );

  const connectWebSocket = useCallback(
    (isConnectionLocked = false, bypassStateGuard = false) => {
      if (
        (connectingRef.current && !isConnectionLocked)
        || (!bypassStateGuard && (isConnecting || isConnected))
      ) {
        return;
      }

      try {
        const wsUrl = getShellWebSocketUrl(nodeIdRef?.current);
        if (!wsUrl) {
          connectingRef.current = false;
          setIsConnecting(false);
          setConnectionError('无法获取终端连接地址，请重新登录或重试。');
          return;
        }

        connectingRef.current = true;
        setConnectionError(null);
        stopHeartbeat();
        setViewportHeldByOther(false);
        setViewportState(null);

        const generation = ++connectionGenerationRef.current;
        setConnectionGeneration(generation);

        const socket = new WebSocket(wsUrl);
        wsRef.current = socket;

        socket.onopen = () => {
          if (!isCurrentConnection(generation, socket)) return;
          sgrNormalizerRef.current?.reset();
          reconnectAttemptRef.current = 0;
          setIsConnected(true);
          setIsConnecting(false);
          setConnectionError(null);
          setPendingRuntimeReconnect(false);
          if (reconnectingForRuntimeConfigRef.current) {
            reconnectingForRuntimeConfigRef.current = false;
            if (runtimeNoticeTimerRef.current !== null) {
              window.clearTimeout(runtimeNoticeTimerRef.current);
            }
            setRuntimeNotice('已按新配置重新连接');
            runtimeNoticeTimerRef.current = window.setTimeout(() => {
              runtimeNoticeTimerRef.current = null;
              setRuntimeNotice(null);
            }, RUNTIME_NOTICE_DISMISS_MS);
          }
          connectingRef.current = false;
          startHeartbeat(socket, generation);

          const currentTerminal = terminalRef.current;
          const currentFitAddon = fitAddonRef.current;
          const currentProject = selectedProjectRef.current;
          if (!currentTerminal || !currentFitAddon || !currentProject || socket.readyState !== WebSocket.OPEN) {
            return;
          }

          if (currentTerminal.element?.clientWidth !== 0 && currentTerminal.element?.clientHeight !== 0) {
            currentFitAddon.fit();
          }
          reportLocalViewportSize(currentTerminal.cols, currentTerminal.rows);
          const forceRestart = forceRestartOnInitRef.current;
          forceRestartOnInitRef.current = false;
          const resolvedAgentId =
            !isPlainShellRef.current && !initialCommandRef.current
              ? (agentIdRef?.current?.trim() || undefined)
              : undefined;

          sendSocketMessage(socket, {
            type: 'init',
            projectPath: resolveShellInitProjectPath(currentProject, resolvedAgentId),
            sessionId: isPlainShellRef.current ? null : selectedSessionRef.current?.id || null,
            terminalId: terminalIdRef?.current,
            ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
            clientId,
            sharedViewport: true,
            hasSession: isPlainShellRef.current ? false : Boolean(selectedSessionRef.current),
            provider: isPlainShellRef.current
              ? 'plain-shell'
              : (resolveSessionProvider(selectedSessionRef.current, providerRef?.current) || readSelectedProvider()),
            cols: currentTerminal.cols,
            rows: currentTerminal.rows,
            initialCommand: initialCommandRef.current,
            isPlainShell: isPlainShellRef.current,
            trackNewSession: !isPlainShellRef.current && !selectedSessionRef.current && !initialCommandRef.current,
            forceRestart,
            // Launch-time flag: bypass mode can only join the CLI's
            // shift+tab cycle when claude starts with it.
            bypassPermissions: bypassPermissionsRef.current,
            // Launch-time too: a CLI picks its colours when it starts.
            colorScheme: isDarkModeRef.current ? 'dark' : 'light',
          });
        };

        socket.onmessage = (event) => {
          if (!isCurrentConnection(generation, socket)) return;
          const rawPayload = typeof event.data === 'string' ? event.data : String(event.data ?? '');
          handleSocketMessage(rawPayload, socket, generation);
        };

        socket.onclose = (event) => {
          if (!isCurrentConnection(generation, socket)) return;
          stopHeartbeat();
          wsRef.current = null;
          setViewportHeldByOther(false);
          setViewportState(null);
          setIsConnected(false);
          setIsConnecting(false);
          setClaudeLaunchColorScheme(null);
          connectingRef.current = false;
          if (event?.reason === RUNTIME_CONFIG_UPDATED_CLOSE_REASON) {
            if (runtimeNoticeTimerRef.current !== null) {
              window.clearTimeout(runtimeNoticeTimerRef.current);
              runtimeNoticeTimerRef.current = null;
            }
            clearPendingHiddenState();
            clearTerminalScreen();
            hasReceivedOutputRef.current = false;
            setHasReceivedOutput(false);
            setConnectionError(null);
            setExternalLock(null);
            headlessAutoTakeoverAttemptedRef.current = false;
            suppressAutoConnectRef.current = false;
            reconnectAttemptRef.current = 0;
            reconnectingForRuntimeConfigRef.current = true;
            setRuntimeNotice('配置已更新，正在按新配置重连…');
            setPendingRuntimeReconnect(true);
            return;
          }
          reconnectAttemptRef.current += 1;
          if (!suppressAutoConnectRef.current && !hasReceivedOutputRef.current) {
            setConnectionError((prev) => prev ?? '终端连接已断开，请重试连接。');
          }
        };

        socket.onerror = () => {
          if (!isCurrentConnection(generation, socket)) return;
          stopHeartbeat();
          wsRef.current = null;
          setViewportHeldByOther(false);
          setViewportState(null);
          reconnectAttemptRef.current += 1;
          socket.close();
          setIsConnected(false);
          setIsConnecting(false);
          setClaudeLaunchColorScheme(null);
          setConnectionError('无法连接终端服务，请检查网络或服务状态后重试。');
          connectingRef.current = false;
        };
      } catch {
        stopHeartbeat();
        setIsConnected(false);
        setIsConnecting(false);
        setConnectionError('无法建立终端连接，请重试。');
        connectingRef.current = false;
        forceRestartOnInitRef.current = false;
      }
    },
    [
      agentIdRef,
      bypassPermissionsRef,
      clearPendingHiddenState,
      clearTerminalScreen,
      clientId,
      fitAddonRef,
      handleSocketMessage,
      initialCommandRef,
      isConnected,
      isConnecting,
      isCurrentConnection,
      isDarkModeRef,
      isPlainShellRef,
      nodeIdRef,
      providerRef,
      reportLocalViewportSize,
      selectedProjectRef,
      selectedSessionRef,
      setViewportHeldByOther,
      startHeartbeat,
      stopHeartbeat,
      terminalIdRef,
      terminalRef,
      wsRef,
    ],
  );

  const connectToShell = useCallback((options?: { forceRestart?: boolean }) => {
    if (!isInitialized || isConnected || isConnecting || connectingRef.current) {
      return;
    }

    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    setExternalLock(null);
    setConnectionError(null);
    hasReceivedOutputRef.current = false;
    setHasReceivedOutput(false);
    headlessAutoTakeoverAttemptedRef.current = false;
    forceRestartOnInitRef.current = Boolean(options?.forceRestart);
    suppressAutoConnectRef.current = false;
    reconnectAttemptRef.current = 0;
    connectingRef.current = true;
    setIsConnecting(true);
    connectWebSocket(true);
  }, [connectWebSocket, isConnected, isConnecting, isInitialized]);

  const reconnectWithOptions = useCallback((options?: {
    forceRestart?: boolean;
    resetHeadlessAutoTakeoverGuard?: boolean;
  }) => {
    if (!isInitialized) return;
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    stopHeartbeat();
    connectionGenerationRef.current += 1;
    setConnectionGeneration(connectionGenerationRef.current);
    setViewportHeldByOther(false);
    setViewportState(null);
    setExternalLock(null);
    setConnectionError(null);
    hasReceivedOutputRef.current = false;
    setHasReceivedOutput(false);
    clearPendingHiddenState();
    closeSocket();
    clearTerminalScreen();
    setIsConnected(false);
    setIsConnecting(true);
    setClaudeLaunchColorScheme(null);
    suppressAutoConnectRef.current = false;
    reconnectAttemptRef.current = 0;
    if (options?.resetHeadlessAutoTakeoverGuard !== false) {
      headlessAutoTakeoverAttemptedRef.current = false;
    }
    forceRestartOnInitRef.current = Boolean(options?.forceRestart);
    connectingRef.current = true;
    connectWebSocket(true, true);
  }, [clearPendingHiddenState, clearTerminalScreen, closeSocket, connectWebSocket, isInitialized, setViewportHeldByOther, stopHeartbeat]);

  const retryExternalLock = useCallback((options?: { forceRestart?: boolean }) => {
    reconnectWithOptions({
      forceRestart: options?.forceRestart,
      resetHeadlessAutoTakeoverGuard: true,
    });
  }, [reconnectWithOptions]);

  useEffect(() => {
    autoTakeoverHeadlessRef.current = () => {
      reconnectWithOptions({
        forceRestart: true,
        resetHeadlessAutoTakeoverGuard: false,
      });
    };
  }, [reconnectWithOptions]);

  const disconnectFromShell = useCallback((options?: { suppressAutoConnect?: boolean }) => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (runtimeNoticeTimerRef.current !== null) {
      window.clearTimeout(runtimeNoticeTimerRef.current);
      runtimeNoticeTimerRef.current = null;
    }
    stopHeartbeat();
    connectionGenerationRef.current += 1;
    setConnectionGeneration(connectionGenerationRef.current);
    setViewportHeldByOther(false);
    setViewportState(null);
    suppressAutoConnectRef.current = Boolean(options?.suppressAutoConnect);
    reconnectAttemptRef.current = 0;
    reconnectingForRuntimeConfigRef.current = false;
    setPendingRuntimeReconnect(false);
    setRuntimeNotice(null);

    clearPendingHiddenState();
    closeSocket();
    clearTerminalScreen();
    setIsConnected(false);
    setIsConnecting(false);
    setConnectionError(null);
    hasReceivedOutputRef.current = false;
    setHasReceivedOutput(false);
    setClaudeLaunchColorScheme(null);
    setExternalLock(null);
    connectingRef.current = false;
    headlessAutoTakeoverAttemptedRef.current = false;
    forceRestartOnInitRef.current = false;
  }, [clearPendingHiddenState, clearTerminalScreen, closeSocket, setViewportHeldByOther, stopHeartbeat]);

  const claimViewport = useCallback(() => {
    const socket = wsRef.current;
    const terminal = terminalRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN || !terminal) {
      return;
    }
    const isVisible = !terminal.element || (terminal.element.clientWidth !== 0 && terminal.element.clientHeight !== 0);
    if (isVisible) {
      fitAddonRef.current?.fit();
    }
    reportLocalViewportSize(terminal.cols, terminal.rows);
    setViewportHeldByOther(false);
    setViewportState((prev) =>
      prev
        ? { ...prev, ownerClientId: clientId, isOwner: true, cols: terminal.cols, rows: terminal.rows }
        : prev,
    );
    if (onSyncLayout) {
      onSyncLayout({
        forceSendResize: true,
        claimViewport: true,
        nudgePtyRedraw: !isPlainShellRef.current,
      });
    } else {
      sendSocketMessage(socket, {
        type: 'claim_viewport',
        cols: terminal.cols,
        rows: terminal.rows,
      });
    }
  }, [clientId, fitAddonRef, isPlainShellRef, onSyncLayout, reportLocalViewportSize, setViewportHeldByOther, terminalRef, wsRef]);

  // Flush output or replay deferred while this Dockview tab was hidden once it becomes visible again.
  useEffect(() => {
    if (!isActive || !isInitialized) {
      return;
    }
    const animationFrameId = window.requestAnimationFrame(() => {
      const terminal = terminalRef.current;
      if (!terminal || isTerminalHidden()) return;
      const pendingReplay = pendingReplayRef.current;
      if (pendingReplay) {
        pendingReplayRef.current = null;
        const trailing = drainHiddenOutput();
        if (isCurrentConnection(pendingReplay.generation, pendingReplay.socket)) {
          applyReplayPayload(pendingReplay, trailing);
        }
        return;
      }
      const buffered = drainHiddenOutput();
      if (!buffered) return;
      const normalizedBuffered = getSgrNormalizer().push(buffered);
      if (!normalizedBuffered) return;
      terminal.write(normalizedBuffered, () => {
        if (terminalRef.current !== terminal) return;
        onSyncLayout?.({ forceSendResize: true });
        onOutputRef?.current?.();
      });
    });
    return () => {
      window.cancelAnimationFrame(animationFrameId);
    };
  }, [applyReplayPayload, drainHiddenOutput, getSgrNormalizer, isActive, isCurrentConnection, isInitialized, isTerminalHidden, onOutputRef, onSyncLayout, terminalRef]);

  useEffect(() => {
    return () => {
      stopHeartbeat();
      connectionGenerationRef.current += 1;
      if (runtimeNoticeTimerRef.current !== null) {
        window.clearTimeout(runtimeNoticeTimerRef.current);
        runtimeNoticeTimerRef.current = null;
      }
    };
  }, [stopHeartbeat]);

  useEffect(() => {
    if (
      (!autoConnect && !pendingRuntimeReconnect) ||
      suppressAutoConnectRef.current ||
      !isInitialized ||
      isConnecting ||
      isConnected
    ) {
      return;
    }

    const attempt = reconnectAttemptRef.current;
    if (attempt === 0) {
      connectToShell();
      return;
    }

    const scheduledGeneration = connectionGenerationRef.current;
    const delay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * (2 ** (attempt - 1)));
    reconnectTimerRef.current = window.setTimeout(() => {
      reconnectTimerRef.current = null;
      if (connectionGenerationRef.current !== scheduledGeneration) {
        return;
      }
      connectToShell();
    }, delay);

    return () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
  }, [autoConnect, connectToShell, isConnected, isConnecting, isInitialized, pendingRuntimeReconnect]);

  const hasViewportMismatch = Boolean(
    isConnected
    && viewportState
    && !viewportState.isOwner
    && (
      localViewportSize === null
      || localViewportSize.cols !== viewportState.cols
      || localViewportSize.rows !== viewportState.rows
    ),
  );

  const headlessBusy = isShellHeadlessBusyLock(externalLock) ? externalLock : null;

  return {
    isConnected,
    isConnecting,
    hasReceivedOutput,
    connectionError,
    runtimeNotice,
    claudeLaunchColorScheme,
    externalLock,
    headlessBusy,
    viewportState,
    hasViewportMismatch,
    connectionGeneration,
    closeSocket,
    connectToShell,
    retryExternalLock,
    disconnectFromShell,
    claimViewport,
    reportLocalViewportSize,
  };
}

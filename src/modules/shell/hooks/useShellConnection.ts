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
} from '@/modules/shell/utils/socket';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { resolveSessionProvider } from '@/shared/utils';

const RECONNECT_BASE_DELAY_MS = 500;
const RECONNECT_MAX_DELAY_MS = 10_000;
const MAX_HIDDEN_OUTPUT_BYTES = 512 * 1024;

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
  onSyncLayout?: (options?: { forceSendResize?: boolean; nudgePtyRedraw?: boolean; scrollToBottom?: boolean }) => void;
  onOutputRef?: MutableRefObject<(() => void) | null>;
};

export const RUNTIME_CONFIG_UPDATED_CLOSE_REASON = 'runtime_config_updated';
const RUNTIME_NOTICE_DISMISS_MS = 3500;

type UseShellConnectionResult = {
  isConnected: boolean;
  isConnecting: boolean;
  hasReceivedOutput: boolean;
  connectionError: string | null;
  runtimeNotice: string | null;
  claudeLaunchColorScheme: 'light' | 'dark' | null;
  externalLock: ShellExternalLockInfo | null;
  closeSocket: () => void;
  connectToShell: (options?: { forceRestart?: boolean }) => void;
  retryExternalLock: (options?: { forceRestart?: boolean }) => void;
  disconnectFromShell: (options?: { suppressAutoConnect?: boolean }) => void;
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
  const hasReceivedOutputRef = useRef(false);
  const connectingRef = useRef(false);
  const forceRestartOnInitRef = useRef(false);
  const suppressAutoConnectRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectingForRuntimeConfigRef = useRef(false);
  const runtimeNoticeTimerRef = useRef<number | null>(null);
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
      if (!terminal) return;
      const token = {};
      replayTokenRef.current = token;
      // Reset before replaying so reconnects never duplicate scrollback or inherit stale TUI modes.
      terminal.reset?.();
      // xterm generates DA/OSC/DSR replies while parsing output. During
      // history restoration these would become unsolicited input in the CLI.
      terminal.options.disableStdin = true;
      if (terminal.element) terminal.element.style.visibility = 'hidden';
      const { cols, rows, socket } = payload;
      if (typeof cols === 'number' && Number.isInteger(cols) && cols > 0
        && typeof rows === 'number' && Number.isInteger(rows) && rows > 0) terminal.resize(cols, rows);
      const replayText = (trailingOutput ? `${payload.data}${trailingOutput}` : payload.data)
        .split(DEC_SYNC_QUERY)
        .join('');
      const sgrNormalizer = getSgrNormalizer();
      sgrNormalizer.reset();
      const normalizedReplay = sgrNormalizer.push(replayText);
      terminal.write(normalizedReplay, () => {
        if (terminalRef.current !== terminal || replayTokenRef.current !== token) return;
        terminal.options.disableStdin = false;
        const isVisible = !terminal.element || (terminal.element.clientWidth !== 0 && terminal.element.clientHeight !== 0);
        if (isVisible) fitAddonRef.current?.fit();
        if (terminal.element) terminal.element.style.visibility = '';
        terminal.refresh(0, terminal.rows - 1);
        terminal.scrollToBottom?.();
        if (wsRef.current === socket) {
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
                if (terminalRef.current !== terminal || replayTokenRef.current !== token || wsRef.current !== socket) return;
                sendSocketMessage(socket, { type: 'resize', cols: terminal.cols, rows: terminal.rows });
              }, 50);
            } else {
              sendSocketMessage(socket, { type: 'resize', cols: terminal.cols, rows: terminal.rows });
            }
          }
          onOutputRef?.current?.();
        }
      });
    },
    [fitAddonRef, getSgrNormalizer, isPlainShellRef, onOutputRef, onSyncLayout, providerRef, selectedSessionRef, terminalRef, wsRef],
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
    (rawPayload: string, socket: WebSocket) => {
      const message = parseShellMessage(rawPayload);
      if (!message) {
        console.error('[Shell] Error handling WebSocket message:', rawPayload);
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
    [applyReplayPayload, clearPendingHiddenState, drainHiddenOutput, enqueueHiddenOutput, getSyncCoalescer, handleProcessCompletion, isTerminalHidden, onSessionIdentifiedRef, selectedSessionRef, terminalRef],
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

        const socket = new WebSocket(wsUrl);
        wsRef.current = socket;

        socket.onopen = () => {
          if (wsRef.current !== socket) return;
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

          const currentTerminal = terminalRef.current;
          const currentFitAddon = fitAddonRef.current;
          const currentProject = selectedProjectRef.current;
          if (!currentTerminal || !currentFitAddon || !currentProject || socket.readyState !== WebSocket.OPEN) {
            return;
          }

          if (currentTerminal.element?.clientWidth !== 0 && currentTerminal.element?.clientHeight !== 0) {
            currentFitAddon.fit();
          }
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
          if (wsRef.current !== socket) return;
          const rawPayload = typeof event.data === 'string' ? event.data : String(event.data ?? '');
          handleSocketMessage(rawPayload, socket);
        };

        socket.onclose = (event) => {
          if (wsRef.current !== socket) return;
          wsRef.current = null;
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
          if (wsRef.current !== socket) return;
          wsRef.current = null;
          reconnectAttemptRef.current += 1;
          socket.close();
          setIsConnected(false);
          setIsConnecting(false);
          setClaudeLaunchColorScheme(null);
          setConnectionError('无法连接终端服务，请检查网络或服务状态后重试。');
          connectingRef.current = false;
        };
      } catch {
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
      fitAddonRef,
      handleSocketMessage,
      initialCommandRef,
      isConnected,
      isConnecting,
      isDarkModeRef,
      isPlainShellRef,
      nodeIdRef,
      providerRef,
      selectedProjectRef,
      selectedSessionRef,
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
    forceRestartOnInitRef.current = Boolean(options?.forceRestart);
    suppressAutoConnectRef.current = false;
    reconnectAttemptRef.current = 0;
    connectingRef.current = true;
    setIsConnecting(true);
    connectWebSocket(true);
  }, [connectWebSocket, isConnected, isConnecting, isInitialized]);

  const retryExternalLock = useCallback((options?: { forceRestart?: boolean }) => {
    if (!isInitialized) return;
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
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
    forceRestartOnInitRef.current = Boolean(options?.forceRestart);
    connectingRef.current = true;
    connectWebSocket(true, true);
  }, [clearPendingHiddenState, clearTerminalScreen, closeSocket, connectWebSocket, isInitialized]);

  const disconnectFromShell = useCallback((options?: { suppressAutoConnect?: boolean }) => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (runtimeNoticeTimerRef.current !== null) {
      window.clearTimeout(runtimeNoticeTimerRef.current);
      runtimeNoticeTimerRef.current = null;
    }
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
    forceRestartOnInitRef.current = false;
  }, [clearPendingHiddenState, clearTerminalScreen, closeSocket]);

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
        if (wsRef.current === pendingReplay.socket) {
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
  }, [applyReplayPayload, drainHiddenOutput, getSgrNormalizer, isActive, isInitialized, isTerminalHidden, onOutputRef, onSyncLayout, terminalRef, wsRef]);

  useEffect(() => {
    return () => {
      if (runtimeNoticeTimerRef.current !== null) {
        window.clearTimeout(runtimeNoticeTimerRef.current);
        runtimeNoticeTimerRef.current = null;
      }
    };
  }, []);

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

    const delay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * (2 ** (attempt - 1)));
    reconnectTimerRef.current = window.setTimeout(() => {
      reconnectTimerRef.current = null;
      connectToShell();
    }, delay);

    return () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
  }, [autoConnect, connectToShell, isConnected, isConnecting, isInitialized, pendingRuntimeReconnect]);

  return {
    isConnected,
    isConnecting,
    hasReceivedOutput,
    connectionError,
    runtimeNotice,
    claudeLaunchColorScheme,
    externalLock,
    closeSocket,
    connectToShell,
    retryExternalLock,
    disconnectFromShell,
  };
}

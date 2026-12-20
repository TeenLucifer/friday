import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

import { useTheme } from '@/shared/context/ThemeContext';
import type { LLMProvider, Project, ProjectSession } from '@/shared/types';
import { resolveSessionProvider } from '@/shared/utils';
import { useShellConnection } from '@/modules/shell/hooks/useShellConnection';
import { useShellTerminal } from '@/modules/shell/hooks/useShellTerminal';
import type { ShellExternalLockInfo } from '@/modules/shell/utils/socket';
import type { TerminalFileLinkTarget } from '@/modules/shell/utils/terminalLinks';

type UseShellRuntimeOptions = {
  selectedProject: Project | null | undefined;
  selectedSession: ProjectSession | null | undefined;
  terminalId?: string;
  nodeId?: string;
  agentId?: string;
  provider?: LLMProvider;
  onSessionIdentified?: (sessionId: string, provider: string) => void;
  initialCommand: string | null | undefined;
  isPlainShell: boolean;
  bypassPermissions: boolean;
  minimal: boolean;
  autoConnect: boolean;
  isRestarting: boolean;
  isActive?: boolean;
  onOpenFile?: (target: TerminalFileLinkTarget) => void;
  readFallbackSelection?: () => Promise<string | null>;
  onProcessComplete?: ((exitCode: number) => void) | null;
  onOutputRef?: MutableRefObject<(() => void) | null>;
};

type UseShellRuntimeResult = {
  terminalContainerRef: RefObject<HTMLDivElement>;
  terminalRef: MutableRefObject<Terminal | null>;
  wsRef: MutableRefObject<WebSocket | null>;
  isConnected: boolean;
  isInitialized: boolean;
  isConnecting: boolean;
  hasReceivedOutput: boolean;
  connectionError: string | null;
  runtimeNotice: string | null;
  isScrolledUp: boolean;
  // A live Claude CLI was launched in the other theme and keeps those colours
  // until it is restarted.
  isClaudeThemeOutdated: boolean;
  externalLock: ShellExternalLockInfo | null;
  connectToShell: (options?: { forceRestart?: boolean }) => void;
  retryExternalLock: (options?: { forceRestart?: boolean }) => void;
  disconnectFromShell: (options?: { suppressAutoConnect?: boolean }) => void;
  syncTerminalLayout: (options?: { forceSendResize?: boolean; nudgePtyRedraw?: boolean; scrollToBottom?: boolean }) => void;
  scrollToBottom: () => void;
};

export function useShellRuntime({
  selectedProject,
  selectedSession,
  terminalId,
  nodeId,
  agentId,
  provider,
  onSessionIdentified,
  initialCommand,
  isPlainShell,
  bypassPermissions,
  minimal,
  autoConnect,
  isRestarting,
  isActive = true,
  onOpenFile,
  readFallbackSelection,
  onProcessComplete,
  onOutputRef,
}: UseShellRuntimeOptions): UseShellRuntimeResult {
  const { isDarkMode } = useTheme();
  const terminalContainerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const selectedProjectRef = useRef(selectedProject);
  const selectedSessionRef = useRef(selectedSession);
  const initialCommandRef = useRef(initialCommand);
  const terminalIdRef = useRef(terminalId);
  const nodeIdRef = useRef(nodeId);
  const agentIdRef = useRef(agentId);
  const providerRef = useRef(provider);
  const onSessionIdentifiedRef = useRef(onSessionIdentified);
  const isPlainShellRef = useRef(isPlainShell);
  const bypassPermissionsRef = useRef(bypassPermissions);
  const isDarkModeRef = useRef(isDarkMode);
  const onProcessCompleteRef = useRef(onProcessComplete);
  const sessionKey = selectedSession ? `${resolveSessionProvider(selectedSession) ?? ''}:${selectedSession.id}` : null;
  const lastSessionKeyRef = useRef<string | null>(sessionKey);

  // Keep mutable values in refs so websocket handlers always read current data.
  useEffect(() => {
    selectedProjectRef.current = selectedProject;
    selectedSessionRef.current = selectedSession;
    initialCommandRef.current = initialCommand;
    terminalIdRef.current = terminalId;
    nodeIdRef.current = nodeId;
    agentIdRef.current = agentId;
    providerRef.current = provider;
    onSessionIdentifiedRef.current = onSessionIdentified;
    isPlainShellRef.current = isPlainShell;
    bypassPermissionsRef.current = bypassPermissions;
    isDarkModeRef.current = isDarkMode;
    onProcessCompleteRef.current = onProcessComplete;
  }, [selectedProject, selectedSession, initialCommand, terminalId, nodeId, agentId, provider, onSessionIdentified, isPlainShell, bypassPermissions, isDarkMode, onProcessComplete]);

  const closeSocket = useCallback(() => {
    const activeSocket = wsRef.current;
    if (!activeSocket) {
      return;
    }

    // A detached socket must never clear or write into its replacement.
    wsRef.current = null;
    activeSocket.onopen = null;
    activeSocket.onmessage = null;
    activeSocket.onclose = null;
    activeSocket.onerror = null;

    if (
      activeSocket.readyState === WebSocket.OPEN ||
      activeSocket.readyState === WebSocket.CONNECTING
    ) {
      activeSocket.close();
    }

  }, []);

  const {
    isInitialized,
    isScrolledUp,
    clearTerminalScreen,
    disposeTerminal,
    syncTerminalLayout,
    scrollToBottom,
  } = useShellTerminal({
    terminalContainerRef,
    terminalRef,
    fitAddonRef,
    wsRef,
    selectedProject,
    nodeId,
    minimal,
    isRestarting,
    isActive,
    onOpenFile,
    readFallbackSelection,
    closeSocket,
  });

  const {
    isConnected,
    isConnecting,
    hasReceivedOutput,
    connectionError,
    runtimeNotice,
    claudeLaunchColorScheme,
    externalLock,
    connectToShell,
    retryExternalLock,
    disconnectFromShell,
  } = useShellConnection({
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
    isActive,
    closeSocket,
    clearTerminalScreen,
    onSyncLayout: syncTerminalLayout,
    onOutputRef,
  });

  const isClaudeThemeOutdated =
    isConnected &&
    claudeLaunchColorScheme !== null &&
    claudeLaunchColorScheme !== (isDarkMode ? 'dark' : 'light');

  useEffect(() => {
    if (!isRestarting) {
      return;
    }

    disconnectFromShell({ suppressAutoConnect: true });
    disposeTerminal();
  }, [disconnectFromShell, disposeTerminal, isRestarting]);

  useEffect(() => {
    if (selectedProject) {
      return;
    }

    disconnectFromShell();
    disposeTerminal();
  }, [disconnectFromShell, disposeTerminal, selectedProject]);

  useEffect(() => {
    if (lastSessionKeyRef.current !== sessionKey && isInitialized) {
      disconnectFromShell();
    }

    lastSessionKeyRef.current = sessionKey;
  }, [disconnectFromShell, isInitialized, sessionKey]);

  return {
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
    isClaudeThemeOutdated,
    externalLock,
    connectToShell,
    retryExternalLock,
    disconnectFromShell,
    syncTerminalLayout,
    scrollToBottom,
  };
}

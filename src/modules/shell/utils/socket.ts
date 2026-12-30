import { buildNodeShellWebSocketUrl } from '@/shared/nodeRouting';

type ShellInitMessage = {
  type: 'init';
  projectPath: string;
  sessionId: string | null;
  terminalId?: string;
  agentId?: string;
  clientId?: string;
  sharedViewport?: boolean;
  hasSession: boolean;
  provider: string;
  cols: number;
  rows: number;
  initialCommand: string | null | undefined;
  isPlainShell: boolean;
  trackNewSession?: boolean;
  forceRestart?: boolean;
  bypassPermissions?: boolean;
  // The app theme at launch, so the server can start a CLI in the colour scheme
  // the terminal is painted in.
  colorScheme?: 'light' | 'dark';
};

type ShellResizeMessage = {
  type: 'resize';
  cols: number;
  rows: number;
  claimViewport?: boolean;
};

type ShellClaimViewportMessage = {
  type: 'claim_viewport';
  cols: number;
  rows: number;
};

type ShellPingMessage = {
  type: 'ping';
  ts?: number;
};

type ShellInputMessage = {
  type: 'input';
  data: string;
};

type ShellKillMessage = {
  type: 'kill';
};

type ShellOutgoingMessage =
  | ShellInitMessage
  | ShellResizeMessage
  | ShellClaimViewportMessage
  | ShellPingMessage
  | ShellInputMessage
  | ShellKillMessage;

export type ShellViewportState = {
  ownerClientId: string | null;
  isOwner: boolean;
  cols: number;
  rows: number;
  clientCount: number;
};

export type ShellExternalLockInfo = {
  provider: string;
  sessionId: string;
  message: string;
  title?: string | null;
  summary?: string | null;
  lastModifiedAt?: string | null;
};

type ShellIncomingMessage =
  | { type: 'output'; data: string }
  // Historical output restores the display without replying to old CLI probes.
  | { type: 'replay'; data: string; cols?: number; rows?: number }
  // Multi-client shared PTY viewport owner & current dimensions.
  | ({ type: 'viewport_state' } & Partial<ShellViewportState>)
  // Application-level heartbeat reply for lid-close / clock-jump recovery.
  | { type: 'pong'; ts?: number }
  // Sent instead of starting a PTY when the project path or session id is
  // rejected, so this is the only signal that the terminal will never start.
  | { type: 'error'; message?: string }
  // Sent when an AGY conversation is already held by a process outside CloudCLI's ptySessionsMap.
  | ({ type: 'external_lock' } & Partial<ShellExternalLockInfo>)
  | { type: 'auth_url'; url?: string }
  // The app theme the Claude CLI in the pty was launched for. A running CLI
  // keeps those colours, including one a reconnect reattaches to.
  | { type: 'claude_theme'; colorScheme?: string }
  | { type: string; [key: string]: unknown };

export function getShellWebSocketUrl(nodeId?: string): string | null {
  return buildNodeShellWebSocketUrl(nodeId);
}

export function parseShellMessage(payload: string): ShellIncomingMessage | null {
  try {
    return JSON.parse(payload) as ShellIncomingMessage;
  } catch {
    return null;
  }
}

export function sendSocketMessage(ws: WebSocket | null, message: ShellOutgoingMessage): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

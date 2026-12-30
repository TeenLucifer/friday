import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { IPty } from 'node-pty';
import { WebSocket } from 'ws';

import { workbenchAgentsDb } from '@/modules/database/index.js';
import { getProviderAdapter, readAgyConversationSummary } from '@/modules/providers/index.js';
import { DEC_SYNC_QUERY } from '@/modules/websocket/services/dec2026-sync.service.js';
import {
  cancelPendingHeadlessDispatches,
  findPendingHeadlessDispatch,
  getHeadlessRuntimeBridge,
  isHeadlessProvider,
} from '@/modules/websocket/services/headless-bridge.js';
import { schedulePendingHandoff } from '@/modules/websocket/services/pty-dispatch.service.js';
import {
  applyBrowserUserInputState,
  bindIndexedCodexShellSession,
  bindProviderSession,
  broadcastSessionFrame,
  cleanupSessionResources,
  clearPendingOutput,
  countOpenSessionClients,
  evictHotPtys,
  findManagedPtyBySessionId,
  findManagedPtyByVerifiedAgent,
  getOpenSessionSockets,
  isUserTypingActive,
  killPtyProcessTree,
  ptySessionsMap,
  resetIdleConfirmation,
  resolveAuthoritativeAgentForShell,
  sendExternalLockFrame,
  spawnManagedPtyEntry,
  verifyAgentIdentityForShellInit,
  type PtySessionEntry,
} from '@/modules/websocket/services/pty-pool.service.js';
import {
  MAX_ANNOUNCED_AUTH_URLS,
  SAFE_SESSION_ID_PATTERN,
  SHELL_URL_PARSE_BUFFER_LIMIT,
  clampTerminalDimension,
  extractUrlsFromText,
  isSafeAgentId,
  normalizeDetectedUrl,
  parseShellMessage,
  readBoolean,
  readColorScheme,
  readString,
  resolveResumeSessionId,
  sendClaudeColorScheme,
  shouldAutoOpenUrlFromOutput,
  type ShellWebSocketDependencies,
} from '@/modules/websocket/services/shell-command-builder.js';
import { resolveWorkbenchRoot } from '@/shared/cli-paths.js';
import { stripAnsiSequences } from '@/shared/utils.js';

export {
  encodeClaudeProjectDirName,
  ensureClaudeProjectTrusted,
  findDriftedClaudeSessionId,
  hasClaudeSessionTranscript,
  normalizeClaudeProjectKey,
  resolveClaudeGlobalConfigPath,
  resolveClaudeProjectDirs,
  type ClaudeConfigPathOptions,
  type EnsureClaudeProjectTrustedOptions,
  type FindDriftedClaudeSessionOptions,
} from '@/modules/websocket/services/claude-project-trust.js';

export {
  ensureCodexProjectTrusted,
  formatCodexProjectTableHeader,
  normalizeCodexProjectKey,
  resolveCodexConfigPath,
  type CodexConfigPathOptions,
  type EnsureCodexProjectTrustedOptions,
} from '@/modules/websocket/services/codex-project-trust.js';

export {
  createClaudeSessionBusyReader,
  readClaudeSessionBusy,
  type ClaudeSessionBusyLookup,
  type ClaudeSessionBusyState,
  type CreateClaudeSessionBusyReaderOptions,
  type ReadClaudeSessionBusyFn,
} from '@/modules/websocket/services/provider-busy-probe.js';

export {
  resolvePlainShellLaunch,
  resolveWindowsPowerShellPath,
  type PlainShellLaunch,
  type ResolvePlainShellOptions,
  type ShellWebSocketDependencies,
} from '@/modules/websocket/services/shell-command-builder.js';

export {
  FRIDAY_HEADLESS_DISPATCH_ENV,
  HEADLESS_PROVIDERS,
  getHeadlessRuntimeBridge,
  isHeadlessDispatchEnabled,
  isHeadlessProvider,
  registerHeadlessRuntimeBridge,
  type HeadlessDispatchRequest,
  type HeadlessDispatchResult,
  type HeadlessInventoryItem,
  type HeadlessProvider,
  type HeadlessReleaseForPtyTakeoverResult,
  type HeadlessRuntimeBridge,
  type HeadlessRuntimeBridgeStatus,
  type HeadlessTurnOutcome,
} from '@/modules/websocket/services/headless-bridge.js';

export {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  DEFAULT_HOT_PTY_SWEEP_INTERVAL_MS,
  DEFAULT_IDLE_CONFIRM_TICKS,
  DEFAULT_IDLE_PTY_TTL_MS,
  DEFAULT_MAX_HOT_PTYS,
  applyBrowserUserInputState,
  bindIndexedCodexShellSession,
  cleanupIdleUnboundDispatchPtys,
  cleanupSessionResources,
  computeIdlePtyFingerprint,
  evictHotPtys,
  findManagedPtyBySessionId,
  getHotPtyLastActivityAt,
  getLiveManagedAgentSessionStatus,
  getManagedPtySnapshot,
  getRegisteredQuotaLaunchEnvProvider,
  hasRecoverableSessionId,
  interruptManagedAgent,
  isManagedPtyBusy,
  isUserTypingActive,
  killPtyProcessTree,
  listAllManagedPtySnapshots,
  listBusyClaudeShellSessions,
  listBusyCodexShellSessions,
  listManagedPtySnapshotsForTask,
  prepareHeadlessAgentLaunchContext,
  ptySessionsMap,
  registerHotPtyProtectionCheck,
  registerQuotaLaunchEnvProvider,
  resolveIdlePtyTtlMs,
  resolveMaxHotPtys,
  shutdownManagedPtys,
  spawnManagedPtyEntry,
  startHotPtyPoolSweeper,
  stopHotPtyPoolSweeper,
  stopManagedPtysForAgent,
  subscribeManagedPtyLifecycle,
  type EvictHotPtysOptions,
  type HeadlessAgentLaunchContext,
  type InterruptManagedAgentResult,
  type LiveManagedAgentSessionStatus,
  type QuotaLaunchEnvProvider,
  type EvictHotPtysResult,
  type HotPtyEvictionReason,
  type HotPtyEvictionRecord,
  type HotPtyProtectionCheck,
  type ManagedPtyLifecycleEvent,
  type ManagedPtyStatusSnapshot,
  type PtySessionEntry,
} from '@/modules/websocket/services/pty-pool.service.js';

export {
  dispatchManagedPtySession,
  formatBracketedPaste,
  nudgeManagedPtyEnter,
  resolvePasteInjectionTiming,
  type DispatchManagedPtyInput,
  type DispatchManagedPtyResult,
  type DispatchManagedPtyTiming,
  type DispatchProvider,
  type NudgeManagedPtyEnterResult,
} from '@/modules/websocket/services/pty-dispatch.service.js';

function isExistingDirectory(candidatePath: string): boolean {
  try {
    return fs.statSync(candidatePath).isDirectory();
  } catch {
    return false;
  }
}

const PLAIN_SHELL_PLACEHOLDER_PATHS = new Set(['', '.', './', '.\\', '~', '~/', '~\\']);

/**
 * Returns true when a plain-shell init payload carries an empty/default placeholder path
 * (e.g. `.`, `./`, `~`, `~/`, `""`, or omitted) rather than an explicit directory path.
 */
export function isPlainShellDefaultPlaceholder(rawProjectPath: unknown): boolean {
  if (rawProjectPath === undefined || rawProjectPath === null) {
    return true;
  }
  if (typeof rawProjectPath !== 'string') {
    return false;
  }
  return PLAIN_SHELL_PLACEHOLDER_PATHS.has(rawProjectPath.trim());
}

/**
 * Safely resolves the default working directory for a plain interactive shell on this node:
 * 1. The node's configured workbench root (`WORKBENCH_ROOT` / `WORKSPACES_ROOT` / `<home>/workbench`) when it exists.
 * 2. `os.homedir()` when it exists.
 * 3. `process.cwd()` as a final existing-directory fallback.
 */
export function resolvePlainShellDefaultDirectory(options?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  cwd?: string;
  isDirectory?: (candidatePath: string) => boolean;
}): string | null {
  const checkDir = options?.isDirectory ?? isExistingDirectory;
  const homeDir = options?.homeDir ?? os.homedir();
  const workbenchRoot = resolveWorkbenchRoot({
    env: options?.env ?? process.env,
    homeDir,
  });
  const candidates = [
    workbenchRoot,
    path.resolve(homeDir),
    options?.cwd ? path.resolve(options.cwd) : process.cwd(),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (checkDir(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Connects the standalone Shell UI WebSocket to a retained managed PTY while
 * keeping process lifecycle ownership on the server.
 */
function resolveInteractiveProviderDisplayName(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  const adapter = getProviderAdapter(normalized);
  if (adapter?.displayName) {
    return adapter.displayName;
  }
  if (normalized === 'cursor') return 'Cursor';
  if (normalized === 'codex') return 'Codex';
  if (normalized === 'opencode') return 'OpenCode';
  if (normalized === 'pi') return 'Pi';
  if (normalized === 'gemini') return 'Gemini CLI';
  if (normalized === 'agy') return 'AGY';
  return 'Claude';
}

/**
 * Consumes a pending engine-switch handoff digest for an agent bound to an interactive terminal
 * (P0-8 / CR-7), ensuring at most 1 attempt via `consumePendingHandoff(agentId, 1)` and scheduling
 * the controlled silent handoff prompt once the TUI input prompt is ready.
 */
export function maybeScheduleInteractivePendingHandoff(options: {
  sessionEntry: PtySessionEntry;
  agentId: string | null | undefined;
  provider: string;
  ws: WebSocket;
  agentsRepository?: ShellWebSocketDependencies['handoffAgentsRepository'];
  timing?: { readySettleMs?: number; submitDelayMs?: number; pasteChunkDelayMs?: number; maxWaitMs?: number };
}): boolean {
  const cleanAgentId = options.agentId?.trim();
  if (
    !cleanAgentId
    || options.sessionEntry.pendingInjection
    || options.sessionEntry.externalLockDetected
    || isUserTypingActive(options.sessionEntry)
  ) {
    return false;
  }
  const repo = options.agentsRepository ?? workbenchAgentsDb;
  try {
    if (!schedulePendingHandoff(options.sessionEntry, cleanAgentId, options.provider, repo, options.timing)) return false;
    if (options.ws.readyState === WebSocket.OPEN) {
      options.ws.send(JSON.stringify({
        type: 'output',
        data: '\x1b[36m[FRIDAY] 检测到引擎切换交接摘要，终端就绪后将读取原会话正文。\x1b[0m\r\n',
      }));
    }
    options.sessionEntry.lastDispatchedAt = Date.now();
    return true;
  } catch {
    // Best-effort: isolated tests without initialized DB skip pending handoff cleanly.
    return false;
  }
}

let nextShellClientSeq = 0;

function ensureSessionClientState(session: PtySessionEntry): {
  clients: Set<WebSocket>;
  sharedClients: Set<WebSocket>;
  clientMeta: Map<WebSocket, { clientId: string; cols: number; rows: number; sharedViewport: boolean }>;
} {
  if (!session.clients) {
    session.clients = new Set(session.ws ? [session.ws] : []);
  }
  if (!session.sharedClients) {
    session.sharedClients = new Set();
  }
  if (!session.clientMeta) {
    session.clientMeta = new Map();
  }
  return {
    clients: session.clients,
    sharedClients: session.sharedClients,
    clientMeta: session.clientMeta,
  };
}

function pruneClosedSessionClients(session: PtySessionEntry): void {
  const { clients, sharedClients, clientMeta } = ensureSessionClientState(session);
  for (const client of [...clients]) {
    if (client.readyState !== WebSocket.OPEN) {
      clients.delete(client);
      sharedClients.delete(client);
      clientMeta.delete(client);
    }
  }
  if (session.viewportOwnerWs && session.viewportOwnerWs.readyState !== WebSocket.OPEN) {
    session.viewportOwnerWs = null;
    session.viewportOwnerClientId = null;
  }
  if (session.ws && session.ws.readyState !== WebSocket.OPEN) {
    session.ws = null;
  }
}

function sendViewportStateToSocket(
  session: PtySessionEntry,
  client: WebSocket,
  ownerClientId: string | null,
  cols: number,
  rows: number,
  clientCount: number,
): void {
  if (client.readyState !== WebSocket.OPEN) return;
  try {
    client.send(
      JSON.stringify({
        type: 'viewport_state',
        ownerClientId,
        isOwner: session.viewportOwnerWs === client,
        cols,
        rows,
        clientCount,
      }),
    );
  } catch {
    // Ignore transient send errors on closing sockets.
  }
}

function broadcastViewportState(session: PtySessionEntry): void {
  pruneClosedSessionClients(session);
  const { sharedClients, clientMeta } = ensureSessionClientState(session);
  if (sharedClients.size === 0) return;

  const openSockets = getOpenSessionSockets(session);
  if (!session.viewportOwnerWs && openSockets.length > 0) {
    session.viewportOwnerWs = openSockets[0];
    session.viewportOwnerClientId = clientMeta.get(openSockets[0])?.clientId ?? null;
    session.ws = openSockets[0];
  }

  const cols = session.viewportCols || session.pty.cols || 80;
  const rows = session.viewportRows || session.pty.rows || 24;
  const ownerClientId = session.viewportOwnerWs
    ? (clientMeta.get(session.viewportOwnerWs)?.clientId ?? session.viewportOwnerClientId ?? null)
    : null;
  const clientCount = openSockets.length;

  for (const client of sharedClients) {
    sendViewportStateToSocket(session, client, ownerClientId, cols, rows, clientCount);
  }
}

function isAttachedSessionClient(session: PtySessionEntry | undefined, ws: WebSocket): boolean {
  if (!session) return false;
  return session.ws === ws || Boolean(session.clients?.has(ws));
}

export function handleShellConnection(
  ws: WebSocket,
  dependencies: ShellWebSocketDependencies,
): void {
  console.log('[INFO] Shell websocket connected');

  let shellProcess: IPty | null = null;
  let ptySessionKey: string | null = null;
  let initInProgress = false;
  let urlDetectionBuffer = '';
  const announcedAuthUrls = new Set<string>();

  ws.on('message', async (rawMessage) => {
    try {
      const data = parseShellMessage(rawMessage);
      if (!data?.type) {
        throw new Error('Invalid websocket payload');
      }

      if (data.type === 'ping') {
        if (ws.readyState === WebSocket.OPEN) {
          const rawTs = (data as Record<string, unknown>).ts;
          ws.send(
            JSON.stringify({
              type: 'pong',
              ts: typeof rawTs === 'number' && Number.isFinite(rawTs) ? rawTs : Date.now(),
            }),
          );
        }
        return;
      }

      if (data.type === 'init') {
        if (ptySessionKey || initInProgress) return;
        initInProgress = true;
        try {
        const sessionId = readString(data.sessionId) || null;
        const terminalId = readString(data.terminalId) || null;
        const requestedAgentId = readString(data.agentId) || null;
        const requestedNodeId = readString(data.nodeId) || null;
        if (terminalId && !SAFE_SESSION_ID_PATTERN.test(terminalId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid terminal ID' }));
          return;
        }
        if (sessionId && !SAFE_SESSION_ID_PATTERN.test(sessionId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid session ID' }));
          return;
        }
        if (requestedAgentId && !isSafeAgentId(requestedAgentId)) {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: 'AGENT_IDENTITY_MISMATCH',
              reason: 'invalid_id',
              message: 'Invalid agent ID',
            }),
          );
          return;
        }
        const hasSession = readBoolean(data.hasSession);
        const provider = readString(data.provider, 'claude');
        const initialCommand = readString(data.initialCommand);
        const forceRestart = readBoolean(data.forceRestart);
        const colorScheme = readColorScheme(data.colorScheme);
        const isPlainShell =
          readBoolean(data.isPlainShell)
          || (!!initialCommand && !hasSession)
          || provider === 'plain-shell';
        const defaultPlainShellDir =
          isPlainShell && isPlainShellDefaultPlaceholder(data.projectPath)
            ? resolvePlainShellDefaultDirectory({
                env: dependencies.sessionDiscoveryEnv ?? process.env,
                homeDir: dependencies.sessionDiscoveryHomeDir ?? os.homedir(),
              })
            : null;
        const projectPath = defaultPlainShellDir ?? readString(data.projectPath, process.cwd());
        const resumeSessionId = isPlainShell ? '' : resolveResumeSessionId(data, dependencies);

        urlDetectionBuffer = '';
        announcedAuthUrls.clear();

        const isLoginCommand =
          !!initialCommand
          && (initialCommand.includes('setup-token')
            || initialCommand.includes('cursor-agent login')
            || initialCommand.includes('auth login'));

        const commandSuffix =
          isPlainShell && initialCommand
            ? `_cmd_${Buffer.from(initialCommand).toString('base64')}`
            : '';

        // Dock restores may carry only a native or indexed session ID. Resolve its local owner
        // before computing the key, restarting the PTY or choosing a launch directory.
        const sessionOwner = !requestedAgentId && !isPlainShell && !isLoginCommand && hasSession && sessionId
          ? resolveAuthoritativeAgentForShell({
              provider, sessionIds: [resumeSessionId, sessionId], projectPath: '', peerId: dependencies.getLocalNodeId?.(),
              resolveAgentForShell: dependencies.resolveAgentForShell,
            })
          : null;
        const explicitOrBoundId = requestedAgentId || sessionOwner?.agentId;
        const agentVerification =
          !isPlainShell && !isLoginCommand && explicitOrBoundId
            ? verifyAgentIdentityForShellInit({
                agentId: explicitOrBoundId,
                provider,
                projectPath,
                requestedNodeId,
                requestedSessionIds: [resumeSessionId, sessionId],
                localNodeId: dependencies.getLocalNodeId?.(),
                getAgentById: dependencies.getAgentById,
              })
            : ({ status: 'absent' } as const);

        if (agentVerification.status === 'rejected') {
          console.warn(
            `[WARN] Shell websocket init rejected agentId=${requestedAgentId} provider=${provider} reason=${agentVerification.reason}`,
          );
          ws.send(
            JSON.stringify({
              type: 'error',
              code: 'AGENT_IDENTITY_MISMATCH',
              reason: agentVerification.reason,
              message: `Invalid agent shell identity (${agentVerification.reason})`,
            }),
          );
          return;
        }

        const verifiedAgent = agentVerification.status === 'verified' ? agentVerification.agent : null;
        let effectiveSessionId = sessionId;
        let effectiveHasSession = hasSession;
        let effectiveResumeSessionId = resumeSessionId;
        let effectiveMessage = verifiedAgent ? { ...data, agentId: verifiedAgent.id } : data;
        let verifiedLivePtyMatch: [string, PtySessionEntry] | null = null;

        if (verifiedAgent) {
          const authoritativeSid =
            verifiedAgent.sessionId && SAFE_SESSION_ID_PATTERN.test(verifiedAgent.sessionId)
              ? verifiedAgent.sessionId
              : null;

          if (verifiedAgent.sessionId && !authoritativeSid) {
            ws.send(JSON.stringify({ type: 'error', code: 'AGENT_RESUME_UNAVAILABLE', message: '原会话 ID 无效' }));
            return;
          }
          if (sessionId && authoritativeSid) {
            const matchesAuthoritative =
              authoritativeSid.toLowerCase() === sessionId.toLowerCase()
              || (Boolean(resumeSessionId) && authoritativeSid.toLowerCase() === resumeSessionId.toLowerCase());
            if (!matchesAuthoritative) {
              console.warn(
                `[WARN] Shell websocket init rejected stale/mismatched sessionId agentId=${verifiedAgent.id} requested=${sessionId} authoritative=${authoritativeSid}`,
              );
              ws.send(
                JSON.stringify({
                  type: 'error',
                  code: 'AGENT_IDENTITY_MISMATCH',
                  reason: 'session_mismatch',
                  message: 'Invalid agent shell identity (session_mismatch)',
                }),
              );
              return;
            }
          } else if (sessionId) {
            // DB sessionId is still null: accept an explicit sessionId ONLY if a live PTY owned by
            // this verified agent already carries that exact sessionId in memory (narrow bind window).
            verifiedLivePtyMatch = findManagedPtyByVerifiedAgent({
              agentId: verifiedAgent.id,
              provider,
              projectPath: verifiedAgent.workspaceDir,
              expectedSessionId: effectiveResumeSessionId || sessionId,
            });
            if (!verifiedLivePtyMatch) {
              console.warn(
                `[WARN] Shell websocket init rejected unbound agent session mismatch agentId=${verifiedAgent.id} requested=${sessionId}`,
              );
              ws.send(
                JSON.stringify({
                  type: 'error',
                  code: 'AGENT_IDENTITY_MISMATCH',
                  reason: 'session_mismatch',
                  message: 'Invalid agent shell identity (session_mismatch)',
                }),
              );
              return;
            }
          }
          if (authoritativeSid) {
            // Native IDs (including non-UUID OpenCode IDs) need not be in the session index yet.
            effectiveSessionId = authoritativeSid;
            effectiveResumeSessionId = authoritativeSid;
            effectiveHasSession = true;
            effectiveMessage = { ...effectiveMessage, sessionId: authoritativeSid, hasSession: true, trackNewSession: false };
          }
        }

        const rawInit = data as Record<string, unknown>;
        const sharedViewport = readBoolean(rawInit.sharedViewport);
        const requestedClientId =
          readString(rawInit.clientId).trim() || `shell-client-${++nextShellClientSeq}`;
        const requestedCols = clampTerminalDimension(data.cols, 80, 10, 500);
        const requestedRows = clampTerminalDimension(data.rows, 24, 4, 200);

        const attachExistingSession = (targetKey: string, targetSession: PtySessionEntry): void => {
          ptySessionKey = targetKey;
          shellProcess = targetSession.pty;
          resetIdleConfirmation(targetSession);
          pruneClosedSessionClients(targetSession);
          const { clients, sharedClients, clientMeta } = ensureSessionClientState(targetSession);

          const existingOpenClients = getOpenSessionSockets(targetSession).filter((client) => client !== ws);
          const canShareMultiClient =
            sharedViewport
            && existingOpenClients.length > 0
            && existingOpenClients.every((client) => sharedClients.has(client));

          if (!canShareMultiClient) {
            clearPendingOutput(targetSession);
            for (const existingClient of existingOpenClients) {
              try {
                existingClient.send(JSON.stringify({ type: 'superseded' }));
              } catch {
                // Ignore send errors on closing sockets.
              }
              clients.delete(existingClient);
              sharedClients.delete(existingClient);
              clientMeta.delete(existingClient);
            }
            targetSession.ws = ws;
            targetSession.viewportOwnerWs = ws;
            targetSession.viewportOwnerClientId = requestedClientId;
          } else if (!targetSession.viewportOwnerWs || targetSession.viewportOwnerWs.readyState !== WebSocket.OPEN) {
            targetSession.viewportOwnerWs = existingOpenClients[0] ?? ws;
            targetSession.viewportOwnerClientId =
              clientMeta.get(targetSession.viewportOwnerWs)?.clientId ?? requestedClientId;
            targetSession.ws = targetSession.viewportOwnerWs;
          }

          clients.add(ws);
          if (sharedViewport) {
            sharedClients.add(ws);
          }
          clientMeta.set(ws, {
            clientId: requestedClientId,
            cols: requestedCols,
            rows: requestedRows,
            sharedViewport,
          });
          if (!targetSession.ws) {
            targetSession.ws = ws;
          }
          if (!targetSession.viewportOwnerWs) {
            targetSession.viewportOwnerWs = ws;
            targetSession.viewportOwnerClientId = requestedClientId;
          }
          targetSession.viewportCols = targetSession.pty.cols || targetSession.viewportCols || requestedCols;
          targetSession.viewportRows = targetSession.pty.rows || targetSession.viewportRows || requestedRows;

          // Emit `viewport_state` before `replay` so newly attached shared clients know whether
          // another window owns PTY dimensions before replay completion triggers layout sync.
          if (sharedClients.size > 0) {
            broadcastViewportState(targetSession);
          }

          ws.send(
            JSON.stringify({
              type: 'replay',
              data: targetSession.buffer.join('').replaceAll(DEC_SYNC_QUERY, ''),
              cols: targetSession.pty.cols,
              rows: targetSession.pty.rows,
            }),
          );
          sendClaudeColorScheme(ws, targetSession.claudeColorScheme);
          const boundSessionId = targetSession.providerSessionId ?? targetSession.sessionId;
          if (boundSessionId) {
            ws.send(JSON.stringify({ type: 'session', sessionId: boundSessionId, provider }));
          }
          if (!isPlainShell && !isLoginCommand && targetSession.agentId) {
            maybeScheduleInteractivePendingHandoff({
              sessionEntry: targetSession,
              agentId: targetSession.agentId,
              provider,
              ws,
              agentsRepository: dependencies.handoffAgentsRepository,
            });
          }
        };

        const lookupIds = [effectiveResumeSessionId, effectiveSessionId].filter(
          (value): value is string => Boolean(value),
        );
        let retainedMatch: [string, PtySessionEntry] | null = verifiedLivePtyMatch;
        if (!retainedMatch && !isPlainShell && effectiveHasSession && lookupIds.length > 0) {
          if (provider === 'codex' && effectiveResumeSessionId) {
            bindIndexedCodexShellSession(effectiveResumeSessionId);
          }
          const sessionMatch = findManagedPtyBySessionId(provider, lookupIds);
          if (
            sessionMatch
            && (!verifiedAgent
              || sessionMatch[1].agentId?.trim() === verifiedAgent.id)
          ) {
            retainedMatch = sessionMatch;
          }
        }
        if (!retainedMatch && !isPlainShell && !isLoginCommand && verifiedAgent) {
          retainedMatch = findManagedPtyByVerifiedAgent({
            agentId: verifiedAgent.id,
            provider,
            projectPath: verifiedAgent.workspaceDir,
            expectedSessionId: effectiveSessionId,
          });
        }

        // Priority 1: Reattach an already-running managed PTY in memory before validating
        // the frontend's projectPath so moved/deleted legacy directories never block attaching
        // to a live session (e.g., background-dispatched in the agent's current workspace).
        if (retainedMatch && !isLoginCommand && !forceRestart) {
          const [retainedKey, retainedSession] = retainedMatch;
          if (retainedSession.externalLockDetected) {
            cleanupSessionResources(retainedSession);
            killPtyProcessTree(retainedSession.pty);
            ptySessionsMap.delete(retainedKey);
            retainedMatch = null;
          } else if (
            !(
              effectiveResumeSessionId
              && retainedSession.providerSessionId
              && retainedSession.providerSessionId !== effectiveResumeSessionId
            )
          ) {
            attachExistingSession(retainedKey, retainedSession);
            return;
          }
        }

        // Cold starts and restarts require the verified workspace or the requested directory.
        const resolvedProjectPath = verifiedAgent?.workspaceDir ?? path.resolve(projectPath);
        const displayProjectPath = verifiedAgent?.workspaceDir ?? projectPath;
        if (!isExistingDirectory(resolvedProjectPath)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid project path' }));
          return;
        }

        const normalizedKeyPath = os.platform() === 'win32' ? resolvedProjectPath.toLowerCase() : resolvedProjectPath;
        const keySessionSegment =
          effectiveSessionId ?? terminalId ?? (verifiedAgent ? `agent-${verifiedAgent.id}` : 'default');
        const computedSessionKey = `${normalizedKeyPath}_${provider}_${keySessionSegment}${commandSuffix}`;
        ptySessionKey = retainedMatch ? retainedMatch[0] : computedSessionKey;

        if (isLoginCommand || forceRestart) {
          const keysToKill = new Set<string>([ptySessionKey, computedSessionKey]);
          for (const keyToKill of keysToKill) {
            const oldSession = ptySessionsMap.get(keyToKill);
            if (!oldSession) continue;
            for (const oldClient of getOpenSessionSockets(oldSession)) {
              if (oldClient !== ws) {
                try {
                  oldClient.send(JSON.stringify({ type: 'superseded' }));
                } catch {
                  // Ignore send errors on closing sockets.
                }
              }
            }
            oldSession.clients?.clear();
            oldSession.sharedClients?.clear();
            oldSession.clientMeta?.clear();
            oldSession.ws = null;
            oldSession.viewportOwnerWs = null;
            oldSession.viewportOwnerClientId = null;
            cleanupSessionResources(oldSession);
            killPtyProcessTree(oldSession.pty);
            ptySessionsMap.delete(keyToKill);
          }
          ptySessionKey = computedSessionKey;
        }

        let existingSession =
          isLoginCommand || forceRestart ? null : ptySessionsMap.get(ptySessionKey);
        if (existingSession?.exited || existingSession?.hibernating) {
          existingSession = null;
        }
        if (existingSession?.externalLockDetected) {
          cleanupSessionResources(existingSession);
          killPtyProcessTree(existingSession.pty);
          ptySessionsMap.delete(ptySessionKey);
          existingSession = null;
        }
        if (
          existingSession
          && verifiedAgent
          && existingSession.agentId
          && existingSession.agentId.trim() !== verifiedAgent.id
        ) {
          ptySessionKey = `${ptySessionKey}_agent-${verifiedAgent.id}_${Date.now()}`;
          existingSession = null;
        }
        if (
          existingSession
          && effectiveResumeSessionId
          && existingSession.providerSessionId
          && existingSession.providerSessionId !== effectiveResumeSessionId
        ) {
          ptySessionKey = `${ptySessionKey}_${Date.now()}`;
          existingSession = null;
        }
        if (existingSession) {
          attachExistingSession(ptySessionKey, existingSession);
          return;
        }

        // Phase 2 mutual-exclusion takeover between headless background runner and interactive PTY.
        // MUST run BEFORE the AGY `readAgySummary` external-lock probe so an active AGY headless
        // runner managed by FRIDAY yields `headless_busy` (1-click takeover) instead of `external_lock`.
        const authoritativeAgent = !isPlainShell
          ? verifiedAgent
            ? {
                peerId: verifiedAgent.nodeId,
                agentId: verifiedAgent.id,
                isCoordinator: verifiedAgent.isCoordinator,
                provider: verifiedAgent.provider,
                model: verifiedAgent.model,
                reasoningEffort: verifiedAgent.reasoningEffort,
                serviceTier: verifiedAgent.serviceTier,
              }
            : resolveAuthoritativeAgentForShell({
                provider,
                sessionIds: lookupIds,
                projectPath: resolvedProjectPath,
                resolveAgentForShell: dependencies.resolveAgentForShell,
              })
          : null;

        let adoptedHeadlessSessionId: string | null = null;
        if (!isPlainShell && !isLoginCommand && isHeadlessProvider(provider)) {
          const takeoverAgentId = verifiedAgent?.id ?? authoritativeAgent?.agentId ?? null;
          const takeoverSessionId = effectiveResumeSessionId || effectiveSessionId || null;
          const headlessBridge = getHeadlessRuntimeBridge();

          if (!forceRestart) {
            const pendingHeadless = findPendingHeadlessDispatch({
              provider,
              sessionId: takeoverSessionId,
              agentId: takeoverAgentId,
            });
            if (pendingHeadless) {
              ptySessionKey = null;
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: 'headless_busy',
                    agentId: takeoverAgentId,
                    provider,
                    sessionId: pendingHeadless.sessionId ?? takeoverSessionId,
                    activeChannelId: pendingHeadless.activeChannelId,
                    runnerKey: pendingHeadless.runnerKey,
                    message: '该员工正在后台执行任务，可点击「停止后台并接管终端」中断当前回合后切入交互终端。',
                  }),
                );
              }
              return;
            }
          } else {
            cancelPendingHeadlessDispatches({
              provider,
              sessionId: takeoverSessionId,
              agentId: takeoverAgentId,
            });
          }

          if (headlessBridge) {
            const statusBeforeRelease = headlessBridge.findStatus({
              provider,
              sessionId: takeoverSessionId,
              agentId: takeoverAgentId,
            });
            let takeoverResult: Awaited<ReturnType<typeof headlessBridge.releaseForPtyTakeover>>;
            try {
              takeoverResult = await headlessBridge.releaseForPtyTakeover({
                provider,
                sessionId: takeoverSessionId,
                agentId: takeoverAgentId,
                forceInterrupt: forceRestart,
              });
            } catch (takeoverError) {
              ptySessionKey = null;
              throw takeoverError;
            }
            if (ws.readyState !== WebSocket.OPEN) {
              ptySessionKey = null;
              return;
            }
            if (!takeoverResult.ok && takeoverResult.reason === 'busy') {
              ptySessionKey = null;
              ws.send(
                JSON.stringify({
                  type: 'headless_busy',
                  agentId: takeoverAgentId,
                  provider,
                  sessionId: takeoverResult.sessionId ?? takeoverSessionId,
                  activeChannelId: takeoverResult.activeChannelId,
                  runnerKey: takeoverResult.runnerKey,
                  message: '该员工正在后台执行任务，可点击「停止后台并接管终端」中断当前回合后切入交互终端。',
                }),
              );
              return;
            }
            const releasedSid = statusBeforeRelease?.sessionId?.trim() || null;
            if (!effectiveResumeSessionId && releasedSid && SAFE_SESSION_ID_PATTERN.test(releasedSid)) {
              adoptedHeadlessSessionId = releasedSid;
              effectiveSessionId = releasedSid;
              effectiveResumeSessionId = releasedSid;
              effectiveHasSession = true;
              effectiveMessage = {
                ...effectiveMessage,
                sessionId: releasedSid,
                hasSession: true,
                trackNewSession: false,
              };
              ptySessionKey = `${normalizedKeyPath}_${provider}_${releasedSid}${commandSuffix}`;
            }

            // Re-check `ptySessionsMap` after awaiting headless shutdown so concurrent WS clients
            // racing the takeover window attach to the first-spawned PTY instead of leaking a duplicate.
            const postTakeoverIds = [effectiveResumeSessionId, effectiveSessionId].filter(
              (value): value is string => Boolean(value),
            );
            let postTakeoverMatch: [string, PtySessionEntry] | null = null;
            const byDirectKey = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
            if (byDirectKey && !byDirectKey.exited && !byDirectKey.hibernating && !byDirectKey.externalLockDetected) {
              const agentOk = !verifiedAgent || !byDirectKey.agentId || byDirectKey.agentId.trim() === verifiedAgent.id;
              const sessionOk =
                !effectiveResumeSessionId
                || !byDirectKey.providerSessionId
                || byDirectKey.providerSessionId === effectiveResumeSessionId;
              if (agentOk && sessionOk) {
                postTakeoverMatch = [ptySessionKey, byDirectKey];
              }
            }
            if (!postTakeoverMatch && postTakeoverIds.length > 0) {
              const bySid = findManagedPtyBySessionId(provider, postTakeoverIds);
              if (
                bySid
                && !bySid[1].externalLockDetected
                && (!verifiedAgent || !bySid[1].agentId || bySid[1].agentId.trim() === verifiedAgent.id)
              ) {
                postTakeoverMatch = bySid;
              }
            }
            if (!postTakeoverMatch && verifiedAgent) {
              postTakeoverMatch = findManagedPtyByVerifiedAgent({
                agentId: verifiedAgent.id,
                provider,
                projectPath: verifiedAgent.workspaceDir,
                expectedSessionId: effectiveSessionId,
              });
            }
            if (postTakeoverMatch) {
              const [racedKey, racedSession] = postTakeoverMatch;
              if (!forceRestart) {
                attachExistingSession(racedKey, racedSession);
                return;
              }
              for (const racedClient of getOpenSessionSockets(racedSession)) {
                if (racedClient !== ws) {
                  try {
                    racedClient.send(JSON.stringify({ type: 'superseded' }));
                  } catch {
                    // Ignore send errors on closing sockets.
                  }
                }
              }
              racedSession.clients?.clear();
              racedSession.sharedClients?.clear();
              racedSession.clientMeta?.clear();
              racedSession.ws = null;
              racedSession.viewportOwnerWs = null;
              racedSession.viewportOwnerClientId = null;
              cleanupSessionResources(racedSession);
              killPtyProcessTree(racedSession.pty);
              ptySessionsMap.delete(racedKey);
            }
          }
        }

        if (!isPlainShell && provider === 'agy' && effectiveHasSession && effectiveResumeSessionId && !forceRestart) {
          const readAgySummary = dependencies.readAgyConversationSummary ?? readAgyConversationSummary;
          const externalSummary = readAgySummary(effectiveResumeSessionId);
          if (externalSummary?.status === 'running') {
            ptySessionKey = null;
            sendExternalLockFrame(ws, 'agy', effectiveResumeSessionId, externalSummary);
            return;
          }
        }

        evictHotPtys({
          readAgySummary: dependencies.readAgyConversationSummary,
          readClaudeSessionBusy: dependencies.readClaudeSessionBusy,
        });

        const currentKey = ptySessionKey;
        const { sessionEntry, claudeColorScheme } = spawnManagedPtyEntry({
          ptyKey: currentKey,
          message: effectiveMessage,
          resolvedProjectPath,
          displayProjectPath,
          provider,
          sessionId: effectiveSessionId,
          resumeSessionId: effectiveResumeSessionId,
          colorScheme,
          isLoginCommand,
          ws,
          agentId: authoritativeAgent?.agentId ?? null,
          taskId: authoritativeAgent?.agentId ?? null,
          dependencies,
          onProcessExited: () => {
            if (ptySessionKey === currentKey) {
              shellProcess = null;
            }
          },
          onSocketAuthOutput: (session, chunk) => {
            const hasUrlHint =
              isLoginCommand
              || chunk.includes('http://')
              || chunk.includes('https://')
              || chunk.includes('OPEN_URL:')
              || urlDetectionBuffer.length > 0;

            if (!hasUrlHint) return;
            const cleanChunk = stripAnsiSequences(chunk);
            urlDetectionBuffer = `${urlDetectionBuffer}${cleanChunk}`.slice(-SHELL_URL_PARSE_BUFFER_LIMIT);
            if (!/https?:\/\//i.test(urlDetectionBuffer)) {
              urlDetectionBuffer = '';
              return;
            }

            const emitAuthUrl = (detectedUrl: string, autoOpen = false) => {
              const normalizedUrl = normalizeDetectedUrl(detectedUrl);
              if (!normalizedUrl) {
                return;
              }

              const isNewUrl = !announcedAuthUrls.has(normalizedUrl);
              if (isNewUrl) {
                if (announcedAuthUrls.size >= MAX_ANNOUNCED_AUTH_URLS) {
                  announcedAuthUrls.clear();
                }
                announcedAuthUrls.add(normalizedUrl);
                broadcastSessionFrame(
                  session,
                  JSON.stringify({
                    type: 'auth_url',
                    url: normalizedUrl,
                    autoOpen,
                  }),
                );
              }
            };

            const normalizedDetectedUrls = extractUrlsFromText(urlDetectionBuffer)
              .map((url) => normalizeDetectedUrl(url))
              .filter((url): url is string => Boolean(url));

            const dedupedDetectedUrls = Array.from(new Set(normalizedDetectedUrls)).filter(
              (url, _, urls) =>
                !urls.some((otherUrl) => otherUrl !== url && otherUrl.startsWith(url)),
            );

            dedupedDetectedUrls.forEach((url) => emitAuthUrl(url, false));

            if (shouldAutoOpenUrlFromOutput(cleanChunk) && dedupedDetectedUrls.length > 0) {
              const bestUrl = dedupedDetectedUrls.reduce((longest, current) =>
                current.length > longest.length ? current : longest,
              );
              emitAuthUrl(bestUrl, true);
            }
          },
        });
        shellProcess = sessionEntry.pty;
        const spawnedState = ensureSessionClientState(sessionEntry);
        spawnedState.clients.add(ws);
        if (sharedViewport) {
          spawnedState.sharedClients.add(ws);
        }
        spawnedState.clientMeta.set(ws, {
          clientId: requestedClientId,
          cols: requestedCols,
          rows: requestedRows,
          sharedViewport,
        });
        sessionEntry.viewportOwnerWs = ws;
        sessionEntry.viewportOwnerClientId = requestedClientId;
        sessionEntry.viewportCols = sessionEntry.pty.cols || requestedCols;
        sessionEntry.viewportRows = sessionEntry.pty.rows || requestedRows;

        let welcomeMsg = `\x1b[36mStarting terminal in: ${displayProjectPath}\x1b[0m\r\n`;
        if (!isPlainShell) {
          const providerName = resolveInteractiveProviderDisplayName(provider);
          welcomeMsg =
            effectiveHasSession && effectiveResumeSessionId
              ? `\x1b[36mResuming ${providerName} session ${effectiveResumeSessionId} in: ${displayProjectPath}\x1b[0m\r\n`
              : `\x1b[36mStarting new ${providerName} session in: ${displayProjectPath}\x1b[0m\r\n`;
        }

        ws.send(
          JSON.stringify({
            type: 'output',
            data: welcomeMsg,
          }),
        );
        sendClaudeColorScheme(ws, claudeColorScheme);
        if (!isPlainShell && (verifiedAgent || adoptedHeadlessSessionId) && effectiveSessionId && !sessionId) {
          ws.send(JSON.stringify({ type: 'session', sessionId: effectiveSessionId, provider }));
        }
        if (sharedViewport) {
          broadcastViewportState(sessionEntry);
        }
        if (!isPlainShell && !isLoginCommand && authoritativeAgent?.agentId) {
          maybeScheduleInteractivePendingHandoff({
            sessionEntry,
            agentId: authoritativeAgent.agentId,
            provider,
            ws,
            agentsRepository: dependencies.handoffAgentsRepository,
          });
        }
        return;
        } finally {
          initInProgress = false;
        }
      }

      if (data.type === 'input') {
        const activeSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
        if (shellProcess && activeSession && isAttachedSessionClient(activeSession, ws)) {
          const input = readString(data.data);
          applyBrowserUserInputState(activeSession, input);
          resetIdleConfirmation(activeSession);
          shellProcess.write(input);
          if (activeSession.pendingClaudeSessionId && /[\r\n]/.test(input)) {
            const committedId = activeSession.pendingClaudeSessionId;
            activeSession.pendingClaudeSessionId = null;
            bindProviderSession(activeSession, committedId);
          }
        }
        return;
      }

      if (data.type === 'resize' || data.type === 'claim_viewport') {
        const activeSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
        if (shellProcess && ptySessionKey && activeSession && isAttachedSessionClient(activeSession, ws)) {
          pruneClosedSessionClients(activeSession);
          const { sharedClients, clientMeta } = ensureSessionClientState(activeSession);
          const nextCols = clampTerminalDimension(data.cols, 80, 10, 500);
          const nextRows = clampTerminalDimension(data.rows, 24, 4, 200);
          const existingMeta = clientMeta.get(ws);
          if (existingMeta) {
            existingMeta.cols = nextCols;
            existingMeta.rows = nextRows;
          }

          const rawResize = data as Record<string, unknown>;
          const isExplicitClaim =
            data.type === 'claim_viewport'
            || readBoolean(rawResize.claimViewport)
            || readBoolean(rawResize.force);
          const currentOwner =
            activeSession.viewportOwnerWs && activeSession.viewportOwnerWs.readyState === WebSocket.OPEN
              ? activeSession.viewportOwnerWs
              : null;

          if (isExplicitClaim || !currentOwner || currentOwner === ws) {
            const ownerChanged = activeSession.viewportOwnerWs !== ws;
            const sizeChanged = activeSession.viewportCols !== nextCols || activeSession.viewportRows !== nextRows;
            activeSession.viewportOwnerWs = ws;
            activeSession.viewportOwnerClientId =
              existingMeta?.clientId ?? activeSession.viewportOwnerClientId ?? null;
            activeSession.ws = ws;
            activeSession.viewportCols = nextCols;
            activeSession.viewportRows = nextRows;
            activeSession.termCols = nextCols;
            activeSession.termRows = nextRows;
            shellProcess.resize(nextCols, nextRows);
            if (sharedClients.size > 0 && (isExplicitClaim || ownerChanged || sizeChanged)) {
              broadcastViewportState(activeSession);
            }
          } else if (sharedClients.has(ws)) {
            const ownerClientId =
              clientMeta.get(currentOwner)?.clientId ?? activeSession.viewportOwnerClientId ?? null;
            sendViewportStateToSocket(
              activeSession,
              ws,
              ownerClientId,
              activeSession.viewportCols || activeSession.pty.cols || 80,
              activeSession.viewportRows || activeSession.pty.rows || 24,
              countOpenSessionClients(activeSession),
            );
          }
        }
        return;
      }

      if (data.type === 'kill') {
        const closingSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
        if (shellProcess && ptySessionKey && closingSession && isAttachedSessionClient(closingSession, ws)) {
          const closingKey = ptySessionKey;
          ptySessionKey = null;
          closingSession.clients?.clear();
          closingSession.sharedClients?.clear();
          closingSession.clientMeta?.clear();
          closingSession.ws = null;
          closingSession.viewportOwnerWs = null;
          closingSession.viewportOwnerClientId = null;
          cleanupSessionResources(closingSession);
          ptySessionsMap.delete(closingKey);
          killPtyProcessTree(shellProcess);
          shellProcess = null;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Shell WebSocket error:', message);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'output',
            data: `\r\n\x1b[31mError: ${message}\x1b[0m\r\n`,
          }),
        );
      }
    }
  });

  ws.on('close', () => {
    if (!ptySessionKey) {
      return;
    }

    const session = ptySessionsMap.get(ptySessionKey);
    if (!session) {
      return;
    }

    if (!isAttachedSessionClient(session, ws)) {
      return;
    }

    const { clients, sharedClients, clientMeta } = ensureSessionClientState(session);
    clients.delete(ws);
    sharedClients.delete(ws);
    clientMeta.delete(ws);
    const remainingOpen = getOpenSessionSockets(session).filter((client) => client !== ws);
    if (remainingOpen.length > 0) {
      if (session.viewportOwnerWs === ws || !session.viewportOwnerWs || session.viewportOwnerWs.readyState !== WebSocket.OPEN) {
        const nextOwner = remainingOpen[0];
        session.viewportOwnerWs = nextOwner;
        session.viewportOwnerClientId = clientMeta.get(nextOwner)?.clientId ?? null;
        session.ws = nextOwner;
      } else if (session.ws === ws) {
        session.ws = session.viewportOwnerWs;
      }
      if (sharedClients.size > 0) {
        broadcastViewportState(session);
      }
      return;
    }

    clearPendingOutput(session);
    session.ws = null;
    session.viewportOwnerWs = null;
    session.viewportOwnerClientId = null;
    evictHotPtys({
      readAgySummary: dependencies.readAgyConversationSummary,
      readClaudeSessionBusy: dependencies.readClaudeSessionBusy,
    });
  });

  ws.on('error', (error) => {
    console.error('[ERROR] Shell WebSocket error:', error);
  });
}

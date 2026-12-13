import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { IPty } from 'node-pty';
import { WebSocket } from 'ws';

import { buildSilentHandoffPrompt } from '@/modules/agents/index.js';
import { workbenchAgentsDb } from '@/modules/database/index.js';
import { getProviderAdapter, readAgyConversationSummary } from '@/modules/providers/index.js';
import { DEC_SYNC_QUERY } from '@/modules/websocket/services/dec2026-sync.service.js';
import { schedulePromptInjectionWhenReady } from '@/modules/websocket/services/pty-dispatch.service.js';
import {
  applyBrowserUserInputState,
  bindIndexedCodexShellSession,
  bindProviderSession,
  cleanupSessionResources,
  clearPendingOutput,
  evictHotPtys,
  findManagedPtyBySessionId,
  findManagedPtyByVerifiedAgent,
  isUserTypingActive,
  killPtyProcessTree,
  ptySessionsMap,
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
} from '@/modules/websocket/services/shell-command-builder.js';

export {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  DEFAULT_HOT_PTY_SWEEP_INTERVAL_MS,
  DEFAULT_IDLE_PTY_TTL_MS,
  DEFAULT_MAX_HOT_PTYS,
  applyBrowserUserInputState,
  bindIndexedCodexShellSession,
  cleanupIdleUnboundDispatchPtys,
  evictHotPtys,
  findManagedPtyBySessionId,
  getHotPtyLastActivityAt,
  getManagedPtySnapshot,
  isUserTypingActive,
  listAllManagedPtySnapshots,
  listBusyClaudeShellSessions,
  listBusyCodexShellSessions,
  listManagedPtySnapshotsForTask,
  registerHotPtyProtectionCheck,
  resolveIdlePtyTtlMs,
  resolveMaxHotPtys,
  shutdownManagedPtys,
  startHotPtyPoolSweeper,
  stopHotPtyPoolSweeper,
  stopManagedPtysForAgent,
  subscribeManagedPtyLifecycle,
  type EvictHotPtysOptions,
  type EvictHotPtysResult,
  type HotPtyEvictionReason,
  type HotPtyEvictionRecord,
  type HotPtyProtectionCheck,
  type ManagedPtyLifecycleEvent,
  type ManagedPtyStatusSnapshot,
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

function defaultResolveAgentFallbackDirectories(
  provider: string,
  sessionIds: string[],
): Array<string | null | undefined> {
  const normalizedProvider = provider.trim();
  if (!normalizedProvider) return [];

  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const rawSessionId of sessionIds) {
    const cleanSessionId = rawSessionId.trim();
    if (!cleanSessionId) continue;
    try {
      const agent = workbenchAgentsDb.getAgentBySession(normalizedProvider, cleanSessionId);
      if (!agent) continue;
      for (const candidateDir of [agent.launchCwd, agent.workspaceDir]) {
        const trimmedDir = candidateDir?.trim();
        if (!trimmedDir || seen.has(trimmedDir)) continue;
        seen.add(trimmedDir);
        candidates.push(trimmedDir);
      }
    } catch {
      // Best-effort read-only lookup: isolated unit tests without an initialized DB fall through safely.
    }
  }
  return candidates;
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
    const pending = repo.getPendingHandoff(cleanAgentId);
    if (!pending.pendingHandoffPath || pending.pendingHandoffAttempts >= 1) {
      return false;
    }
    if (!fs.existsSync(pending.pendingHandoffPath)) {
      repo.clearPendingHandoff(cleanAgentId);
      return false;
    }
    if (options.ws.readyState === WebSocket.OPEN) {
      options.ws.send(
        JSON.stringify({
          type: 'output',
          data: `\x1b[36m[FRIDAY] 检测到引擎切换交接摘要（${path.basename(pending.pendingHandoffPath)}），终端就绪后将自动加载上下文...\x1b[0m\r\n`,
        }),
      );
    }
    options.sessionEntry.lastDispatchedAt = Date.now();
    // Defer `consumePendingHandoff` into the readiness resolver so pre-delivery aborts (exit,
    // hibernate, external lock, forceRestart) or active typing pauses never swallow the handoff.
    schedulePromptInjectionWhenReady(
      options.sessionEntry,
      () => {
        const consumed = repo.consumePendingHandoff(cleanAgentId, 1);
        if (!consumed.consumed || !consumed.handoffPath || !fs.existsSync(consumed.handoffPath)) {
          return null;
        }
        const agentRow = repo.getAgent(cleanAgentId);
        const filenameMatch = path.basename(consumed.handoffPath).match(/^handoff-\d+-([a-z0-9_-]+)\.md$/i);
        const fromProvider = filenameMatch?.[1] || 'previous-engine';
        return buildSilentHandoffPrompt({
          agentName: agentRow?.name || cleanAgentId,
          fromProvider,
          targetProvider: options.provider,
          handoffPath: consumed.handoffPath,
          workspaceDir: agentRow?.workspaceDir ?? null,
        });
      },
      options.timing,
    );
    return true;
  } catch {
    // Best-effort: isolated tests without initialized DB skip pending handoff cleanly.
    return false;
  }
}

export function handleShellConnection(
  ws: WebSocket,
  dependencies: ShellWebSocketDependencies,
): void {
  console.log('[INFO] Shell websocket connected');

  let shellProcess: IPty | null = null;
  let ptySessionKey: string | null = null;
  let urlDetectionBuffer = '';
  const announcedAuthUrls = new Set<string>();

  ws.on('message', async (rawMessage) => {
    try {
      const data = parseShellMessage(rawMessage);
      if (!data?.type) {
        throw new Error('Invalid websocket payload');
      }

      if (data.type === 'init') {
        if (ptySessionKey) return;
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

        const agentVerification =
          !isPlainShell && !isLoginCommand && requestedAgentId
            ? verifyAgentIdentityForShellInit({
                agentId: requestedAgentId,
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
        let effectiveMessage = data;
        let verifiedLivePtyMatch: [string, PtySessionEntry] | null = null;

        if (verifiedAgent) {
          const authoritativeSid =
            verifiedAgent.sessionId && SAFE_SESSION_ID_PATTERN.test(verifiedAgent.sessionId)
              ? verifiedAgent.sessionId
              : null;

          if (!sessionId) {
            if (authoritativeSid) {
              effectiveSessionId = authoritativeSid;
              effectiveHasSession = true;
              effectiveMessage = {
                ...data,
                sessionId: authoritativeSid,
                hasSession: true,
                trackNewSession: false,
              };
              effectiveResumeSessionId = resolveResumeSessionId(effectiveMessage, dependencies);
            }
          } else if (authoritativeSid) {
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
          } else {
            // DB sessionId is still null: accept an explicit sessionId ONLY if a live PTY owned by
            // this verified agent already carries that exact sessionId in memory (narrow bind window).
            verifiedLivePtyMatch = findManagedPtyByVerifiedAgent({
              agentId: verifiedAgent.id,
              provider,
              projectPath,
              allowedDirs: [verifiedAgent.launchCwd, verifiedAgent.workspaceDir],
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
        }

        const attachExistingSession = (targetKey: string, targetSession: PtySessionEntry): void => {
          ptySessionKey = targetKey;
          shellProcess = targetSession.pty;
          clearPendingOutput(targetSession);
          if (targetSession.ws && targetSession.ws !== ws && targetSession.ws.readyState === WebSocket.OPEN) {
            targetSession.ws.send(JSON.stringify({ type: 'superseded' }));
          }
          targetSession.ws = ws;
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
              || !sessionMatch[1].agentId
              || sessionMatch[1].agentId.trim() === verifiedAgent.id)
          ) {
            retainedMatch = sessionMatch;
          }
        }
        if (!retainedMatch && !isPlainShell && !isLoginCommand && verifiedAgent) {
          retainedMatch = findManagedPtyByVerifiedAgent({
            agentId: verifiedAgent.id,
            provider,
            projectPath,
            allowedDirs: [verifiedAgent.launchCwd, verifiedAgent.workspaceDir],
            expectedSessionId: effectiveSessionId,
          });
        }

        // Priority 1: Reattach an already-running managed PTY in memory before validating
        // the frontend's projectPath so moved/deleted legacy directories never block attaching
        // to a live session (e.g., background-dispatched in the agent's current launchCwd).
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

        // Priority 2: Cold launch (or restart/mismatch) requires a valid existing directory.
        // For a verified bound agent whose caller passed a generic entry dir (e.g. workbench root
        // or a moved legacy path), resolve to the agent's own valid launchCwd / workspaceDir.
        let resolvedProjectPath = path.resolve(projectPath);
        let displayProjectPath = projectPath;
        if (!isPlainShell && verifiedAgent) {
          const agentDirs = [verifiedAgent.launchCwd, verifiedAgent.workspaceDir]
            .map((dir) => (typeof dir === 'string' && dir.trim() && path.isAbsolute(dir.trim()) ? path.resolve(dir.trim()) : null))
            .filter((dir): dir is string => Boolean(dir));
          const requestedNorm =
            os.platform() === 'win32' ? resolvedProjectPath.toLowerCase() : resolvedProjectPath;
          const matchesAgentDir = agentDirs.some(
            (dir) => (os.platform() === 'win32' ? dir.toLowerCase() : dir) === requestedNorm,
          );
          if (agentDirs.length > 0 && !matchesAgentDir) {
            const preferredAgentDir = agentDirs.find((dir) => isExistingDirectory(dir));
            if (preferredAgentDir) {
              resolvedProjectPath = preferredAgentDir;
              displayProjectPath = preferredAgentDir;
            }
          }
        }
        if (!isExistingDirectory(resolvedProjectPath)) {
          let fallbackDir: string | null = null;
          if (!isPlainShell && lookupIds.length > 0) {
            const resolveFallbackDirs =
              dependencies.resolveAgentFallbackDirectories ?? defaultResolveAgentFallbackDirectories;
            const candidates = [
              verifiedAgent?.launchCwd,
              verifiedAgent?.workspaceDir,
              ...resolveFallbackDirs(provider, lookupIds),
            ];
            for (const candidate of candidates) {
              const trimmedCandidate = typeof candidate === 'string' ? candidate.trim() : '';
              if (!trimmedCandidate || !path.isAbsolute(trimmedCandidate)) continue;
              const resolvedCandidate = path.resolve(trimmedCandidate);
              if (isExistingDirectory(resolvedCandidate)) {
                fallbackDir = resolvedCandidate;
                break;
              }
            }
          }

          if (fallbackDir) {
            console.log(
              `[INFO] Shell websocket fallback cwd provider=${provider} sessionId=${lookupIds[0]} stalePath=${resolvedProjectPath} fallbackPath=${fallbackDir}`,
            );
            resolvedProjectPath = fallbackDir;
            displayProjectPath = fallbackDir;
          } else {
            ws.send(JSON.stringify({ type: 'error', message: 'Invalid project path' }));
            return;
          }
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
            if (oldSession.ws && oldSession.ws !== ws && oldSession.ws.readyState === WebSocket.OPEN) {
              oldSession.ws.send(JSON.stringify({ type: 'superseded' }));
            }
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
        const authoritativeAgent = !isPlainShell
          ? verifiedAgent
            ? {
                peerId: verifiedAgent.nodeId,
                agentId: verifiedAgent.id,
                role: verifiedAgent.role,
                provider: verifiedAgent.provider,
                model: verifiedAgent.model,
                reasoningEffort: verifiedAgent.reasoningEffort,
              }
            : resolveAuthoritativeAgentForShell({
                provider,
                sessionIds: lookupIds,
                projectPath: resolvedProjectPath,
                resolveAgentForShell: dependencies.resolveAgentForShell,
              })
          : null;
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
                if (session.ws && session.ws.readyState === WebSocket.OPEN) {
                  session.ws.send(
                    JSON.stringify({
                      type: 'auth_url',
                      url: normalizedUrl,
                      autoOpen,
                    }),
                  );
                }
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
        if (!isPlainShell && verifiedAgent && effectiveSessionId && !sessionId) {
          ws.send(JSON.stringify({ type: 'session', sessionId: effectiveSessionId, provider }));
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
      }

      if (data.type === 'input') {
        const activeSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
        if (shellProcess && activeSession?.ws === ws) {
          const input = readString(data.data);
          applyBrowserUserInputState(activeSession, input);
          shellProcess.write(input);
          if (activeSession.pendingClaudeSessionId && /[\r\n]/.test(input)) {
            const committedId = activeSession.pendingClaudeSessionId;
            activeSession.pendingClaudeSessionId = null;
            bindProviderSession(activeSession, committedId);
          }
        }
        return;
      }

      if (data.type === 'resize') {
        if (shellProcess && ptySessionKey && ptySessionsMap.get(ptySessionKey)?.ws === ws) {
          shellProcess.resize(
            clampTerminalDimension(data.cols, 80, 10, 500),
            clampTerminalDimension(data.rows, 24, 4, 200),
          );
        }
        return;
      }

      if (data.type === 'kill') {
        const closingSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
        if (shellProcess && ptySessionKey && closingSession?.ws === ws) {
          const closingKey = ptySessionKey;
          ptySessionKey = null;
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

    if (session.ws !== ws) {
      return;
    }

    clearPendingOutput(session);
    session.ws = null;
    evictHotPtys({
      readAgySummary: dependencies.readAgyConversationSummary,
      readClaudeSessionBusy: dependencies.readClaudeSessionBusy,
    });
  });

  ws.on('error', (error) => {
    console.error('[ERROR] Shell WebSocket error:', error);
  });
}

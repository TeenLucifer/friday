import fsSync from 'node:fs';
import path from 'node:path';

import {
  sessionsDb,
  workbenchAgentsDb,
  type WorkbenchAgentsRepository,
} from '@/modules/database/index.js';
import {
  buildAgentParticipantKey,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  isCoordinatorAgentId,
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_DISPLAY_NAME,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  resolveProjectChannelRef,
} from '@/modules/group-chat/channel-addressing.js';
import {
  createDeliveryConfirmationManager,
  DEFAULT_DELIVERY_CONFIRM_DELAY_MS,
  DEFAULT_DELIVERY_INJECTION_MAX_WAIT_MS,
  DEFAULT_DELIVERY_INJECTION_POLL_MS,
  DEFAULT_DELIVERY_RETRY_DELAY_MS,
  type PendingDeliveryConfirmation,
} from '@/modules/group-chat/delivery-confirmation.js';
import type { GroupChatService } from '@/modules/group-chat/group-chat.service.js';
import {
  buildDmWakeupPrompt,
  buildMainGroupUserMentionPrompt,
  buildOwnerWakeupPrompt,
  buildProjectGroupWakeupPrompt,
  buildProjectOnboardingPrompt,
  formatWakeupMessageTime,
  MAX_WAKEUP_BATCH_BODY_CHARS,
  MAX_WAKEUP_MESSAGE_BODY_CHARS,
  parseWakeupMessageTimestampMs,
  summarizeRecentOutput,
  type ProjectOnboardingWakeupInput,
  type ProjectOnboardingWakeupResult,
} from '@/modules/group-chat/wakeup-prompts.js';
import {
  buildWakeTargetKey,
  getReaderIdForTarget,
  isAgentToAgentDm,
  isSameParticipantNode,
  isTargetStillInProjectChannel,
  parseWakeTargetKey,
  resolveDmWakeTargets,
  resolveMainGroupOwnerMentionTargets,
  resolveMainGroupUserMentionTargets,
  resolveProjectGroupWakeTargets,
  shouldWakeGroupOwner,
  WAKE_TARGET_SEP,
  type DmWakeTarget,
} from '@/modules/group-chat/wakeup-routing.js';
import { LOCAL_NODE_ID } from '@/modules/nodes/index.js';
import type { TasksService, WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import {
  broadcastToConnectedClients,
  dispatchManagedPtySession,
  listAllManagedPtySnapshots,
  listManagedPtySnapshotsForTask,
  nudgeManagedPtyEnter,
  registerHotPtyProtectionCheck,
  subscribeManagedPtyLifecycle,
  type DispatchManagedPtyInput,
  type DispatchManagedPtyResult,
  type DispatchProvider,
  type HotPtyProtectionCheck,
  type ManagedPtyLifecycleEvent,
  type ManagedPtyStatusSnapshot,
  type NudgeManagedPtyEnterResult,
} from '@/modules/websocket/index.js';
import type {
  GroupChannelRecord,
  GroupMessageRecord,
} from '@/shared/types.js';

export {
  buildDmWakeupPrompt,
  buildMainGroupUserMentionPrompt,
  buildOwnerWakeupPrompt,
  buildProjectGroupWakeupPrompt,
  buildProjectOnboardingPrompt,
  formatWakeupMessageTime,
  isSameParticipantNode,
  MAX_WAKEUP_BATCH_BODY_CHARS,
  MAX_WAKEUP_MESSAGE_BODY_CHARS,
  resolveDmWakeTargets,
  resolveMainGroupOwnerMentionTargets,
  resolveMainGroupUserMentionTargets,
  resolveProjectGroupWakeTargets,
  shouldWakeGroupOwner,
};
export type {
  DmWakeTarget,
  ProjectOnboardingWakeupInput,
  ProjectOnboardingWakeupResult,
};

const VALID_DISPATCH_PROVIDERS = new Set<DispatchProvider>(['agy', 'codex', 'claude']);
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_WAKEUP_DEBOUNCE_MS = 150;
const DEFAULT_MAX_AGENT_DM_HOPS = 6;
const DEFAULT_AGENT_DM_HOP_WINDOW_MS = 10 * 60 * 1_000;
const MAX_DM_HOP_STATES = 500;
const WAKEUP_FAILURE_BACKOFF_INITIAL_MS = 1_000;
const WAKEUP_FAILURE_BACKOFF_MAX_MS = 60_000;
const DEFAULT_ONBOARDING_DEDUPE_WINDOW_MS = 10_000;
const INITIAL_DM_WAKEUP_WINDOW_MS = 10 * 60 * 1_000;
const INITIAL_DM_WAKEUP_MAX_MESSAGES = 8;
const MAX_REPLAYED_MESSAGE_IDS = 5_000;
const REPLAY_CURSOR_SKEW_GRACE_MS = 5_000;
const NO_CONVERSATION_FOUND_REGEX =
  /No conversation found with session ID(?:\s*:\s*([a-zA-Z0-9_.\-:]+))?/i;

function selectInitialDmWakeupWindow(messages: GroupMessageRecord[]): GroupMessageRecord[] {
  if (messages.length <= 1) return messages;
  const latest = messages[messages.length - 1];
  const latestMs = parseWakeupMessageTimestampMs(latest.createdAt);
  const withinWindow = latestMs === null
    ? messages
    : messages.filter((msg) => {
        if (msg.id === latest.id) return true;
        const msgMs = parseWakeupMessageTimestampMs(msg.createdAt);
        return msgMs !== null && Math.abs(latestMs - msgMs) <= INITIAL_DM_WAKEUP_WINDOW_MS;
      });
  if (withinWindow.length <= INITIAL_DM_WAKEUP_MAX_MESSAGES) {
    return withinWindow;
  }
  return withinWindow.slice(-INITIAL_DM_WAKEUP_MAX_MESSAGES);
}

export type GroupChatCoordinatorDependencies = {
  workbenchRoot: string;
  groupChatService: GroupChatService;
  tasksService: Pick<TasksService, 'readTask'> & Partial<Pick<TasksService, 'listTaskMembers'>>;
  agentsRepository?: Pick<WorkbenchAgentsRepository, 'getAgent' | 'updateAgent'>
    & Partial<Pick<WorkbenchAgentsRepository, 'listAgents' | 'getAgentBySession'>>;
  broadcastAgentsUpdated?: (agentId: string) => void;
  resolveProviderSessionId?: (sessionId: string, provider: string) => string | null | undefined;
  resolveSessionProvider?: (sessionId: string) => string | null | undefined;
  dispatchPty?: (input: DispatchManagedPtyInput) => DispatchManagedPtyResult;
  getPtySnapshot?: (options: {
    taskId?: string | null;
    provider?: string;
    sessionId?: string | null;
    ptyKey?: string | null;
    busyGraceMs?: number;
  }) => ManagedPtyStatusSnapshot;
  nudgePtyEnter?: (ptyKey: string) => NudgeManagedPtyEnterResult;
  listTaskPtySnapshots?: typeof listManagedPtySnapshotsForTask;
  listAllPtySnapshots?: typeof listAllManagedPtySnapshots;
  subscribePtyLifecycle?: typeof subscribeManagedPtyLifecycle;
  registerHotPtyProtection?: typeof registerHotPtyProtectionCheck;
  pollIntervalMs?: number;
  wakeupDebounceMs?: number;
  /** Delay after injection completes before Stage 1 Enter nudge (0 disables delivery confirmation). */
  deliveryConfirmDelayMs?: number;
  /** Delay after Stage 1 Enter nudge before Stage 2 single full re-dispatch. */
  deliveryRetryDelayMs?: number;
  /** Polling interval while waiting for `pendingInjection` to finish on newly created/chunked PTYs. */
  deliveryInjectionPollMs?: number;
  /** Max wait for `pendingInjection` to clear before abandoning confirmation. */
  deliveryInjectionMaxWaitMs?: number;
  maxAgentDmHops?: number;
  agentDmHopWindowMs?: number;
  onboardingDedupeWindowMs?: number;
  now?: () => number;
};

export type OwnerWakeupResult =
  | { status: 'no_unread' }
  | { status: 'queued_busy'; pendingCount: number }
  | { status: 'skipped_no_target'; pendingCount: number }
  | {
    status: 'dispatched';
    deliveredCount: number;
    maxMessageId: number;
    dispatchStatus: 'reused' | 'created';
    taskId?: string;
    sessionId?: string;
    channelId?: string;
  };

type TrackedPtyState = {
  state: ManagedPtyStatusSnapshot['state'];
  busy: boolean;
  turnStartedAt: number | null;
  lastDispatchedAt: number | null;
  taskId: string | null;
  provider: string;
  sessionId: string | null;
};

type DmHopWindowState = {
  hops: number;
  windowStartAt: number;
  paused: boolean;
};

function isDispatchProvider(value: string | null | undefined): value is DispatchProvider {
  return typeof value === 'string' && VALID_DISPATCH_PROVIDERS.has(value as DispatchProvider);
}

function resolveTaskLaunchCwd(
  task: WorkbenchTaskRecord,
  workbenchRoot: string,
  options: { isNewSession: boolean },
): string {
  // Brand-new sessions (and `_friday`) launch inside `tasks/<id>/` so CLIs natively load
  // the per-task `AGENTS.md` context file. Resuming older bound sessions preserves the
  // legacy `workbenchRoot` cwd so historical `--resume` invocations remain compatible.
  if (options.isNewSession || task.id === OWNER_TASK_ID) {
    if (task.taskDir) {
      try {
        if (fsSync.statSync(task.taskDir).isDirectory()) {
          return task.taskDir;
        }
      } catch {
        // Fall through to try ensuring taskDir or falling back to workbenchRoot.
      }
      try {
        fsSync.mkdirSync(task.taskDir, { recursive: true });
        return task.taskDir;
      } catch {
        // Fall back to workbenchRoot below.
      }
    }
  }
  return path.resolve(workbenchRoot);
}

type CoordinatorAgentRecord = NonNullable<ReturnType<WorkbenchAgentsRepository['getAgent']>>;

function resolveAgentLaunchCwd(
  agent: Pick<CoordinatorAgentRecord, 'launchCwd' | 'workspaceDir'> | null,
  task: WorkbenchTaskRecord | null,
  workbenchRoot: string,
  options: { isNewSession: boolean },
): string {
  const candidates = [agent?.launchCwd?.trim(), agent?.workspaceDir?.trim()].filter(
    (value): value is string => Boolean(value),
  );
  for (const dir of candidates) {
    try {
      if (fsSync.statSync(dir).isDirectory()) {
        return dir;
      }
    } catch {
      // Try creating the personal agent workspace directory below.
    }
    try {
      fsSync.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      // Fall through to next candidate or task launch cwd.
    }
  }
  return task ? resolveTaskLaunchCwd(task, workbenchRoot, options) : workbenchRoot;
}

/**
 * Coordinates crash-only system alerts and non-overlapping batch wakeups across:
 * 1. Main group (`'group'`): wakes ONLY `_friday` (never ordinary worker tasks);
 * 2. Transparent 1-on-1 DMs (`'dm:...'`): wakes the exact target session (`session:...`)
 *    or task (`task:...`) on its owning node, reusing idle PTYs, queueing while busy/typing,
 *    cold-resuming hibernated sessions or launching default `agy` in `tasks/<id>/`, and
 *    circuit-breaking excessive ordinary-agent DM loops.
 */
export function createGroupChatCoordinator(dependencies: GroupChatCoordinatorDependencies) {
  const {
    workbenchRoot,
    groupChatService,
    tasksService,
    agentsRepository = workbenchAgentsDb,
    broadcastAgentsUpdated = (agentId: string) => {
      try {
        broadcastToConnectedClients(JSON.stringify({ type: 'agents_updated', agentId }));
      } catch {
        // Ignore when WebSocket server is not started in isolated unit tests.
      }
    },
    resolveProviderSessionId = (sessionId) => sessionId,
    resolveSessionProvider,
    dispatchPty = (input) => dispatchManagedPtySession(input, { resolveProviderSessionId }),
    nudgePtyEnter = nudgeManagedPtyEnter,
    listTaskPtySnapshots = listManagedPtySnapshotsForTask,
    listAllPtySnapshots = listAllManagedPtySnapshots,
    subscribePtyLifecycle = subscribeManagedPtyLifecycle,
    registerHotPtyProtection = registerHotPtyProtectionCheck,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    wakeupDebounceMs = DEFAULT_WAKEUP_DEBOUNCE_MS,
    deliveryConfirmDelayMs = DEFAULT_DELIVERY_CONFIRM_DELAY_MS,
    deliveryRetryDelayMs = DEFAULT_DELIVERY_RETRY_DELAY_MS,
    deliveryInjectionPollMs = DEFAULT_DELIVERY_INJECTION_POLL_MS,
    deliveryInjectionMaxWaitMs = DEFAULT_DELIVERY_INJECTION_MAX_WAIT_MS,
    maxAgentDmHops = DEFAULT_MAX_AGENT_DM_HOPS,
    agentDmHopWindowMs = DEFAULT_AGENT_DM_HOP_WINDOW_MS,
    onboardingDedupeWindowMs = DEFAULT_ONBOARDING_DEDUPE_WINDOW_MS,
    now = () => Date.now(),
  } = dependencies;
  const hasCustomSnapshotProvider = Boolean(
    dependencies.getPtySnapshot || dependencies.listAllPtySnapshots || dependencies.listTaskPtySnapshots,
  );

  const safeGetAgent = (agentId?: string | null): CoordinatorAgentRecord | null => {
    const cleanId = agentId?.trim();
    if (!cleanId) return null;
    try {
      return agentsRepository.getAgent(cleanId);
    } catch {
      // Isolated group-chat unit tests may not initialize `workbench_agents`.
      return null;
    }
  };

  const safeUpdateAgentSession = (
    agentId: string,
    sessionId: string,
    provider: DispatchProvider,
  ): CoordinatorAgentRecord | null => {
    try {
      const updated = agentsRepository.updateAgent(agentId, { sessionId, provider });
      if (updated) {
        broadcastAgentsUpdated(agentId);
      }
      return updated;
    } catch {
      return null;
    }
  };

  const safeListLocalAgents = (): CoordinatorAgentRecord[] => {
    try {
      return agentsRepository.listAgents?.({ includeArchived: false }) ?? [];
    } catch {
      return [];
    }
  };

  const safeResolveSessionProvider = (sessionId?: string | null): DispatchProvider | null => {
    const cleanId = sessionId?.trim();
    if (!cleanId) return null;
    try {
      if (resolveSessionProvider) {
        const resolved = resolveSessionProvider(cleanId)?.trim();
        return isDispatchProvider(resolved) ? resolved : null;
      }
      const row =
        sessionsDb.getSessionById(cleanId)
        ?? sessionsDb.getSessionByProviderSessionId(cleanId);
      const provider = row?.provider?.trim();
      return isDispatchProvider(provider) ? provider : null;
    } catch {
      // Isolated group-chat unit tests may not initialize SQLite `sessions`.
      return null;
    }
  };

  const resolveLocalCoordinatorMentionId = (): string => {
    const localCoords = safeListLocalAgents().filter((a) =>
      isCoordinatorAgentId(a.id, { role: a.role, nodeId: LOCAL_NODE_ID }),
    );
    const preferred = localCoords.find((a) => a.id === OWNER_TASK_ID || a.id.endsWith('-high')) ?? localCoords[0];
    if (preferred?.id) {
      return buildAgentParticipantKey(LOCAL_NODE_ID, preferred.id);
    }
    return buildTaskParticipantKey(LOCAL_NODE_ID, OWNER_TASK_ID);
  };

  const trackedPtys = new Map<string, TrackedPtyState>();
  const ptyKeyToAgentId = new Map<string, string>();
  const clearedInvalidSessionIds = new Set<string>();
  const announcedCrashExits = new Set<string>();
  const replayedMessageIds = new Set<number>();
  const recordReplayedMessageId = (messageId: number): void => {
    if (!Number.isInteger(messageId) || messageId <= 0) return;
    replayedMessageIds.add(messageId);
    if (replayedMessageIds.size > MAX_REPLAYED_MESSAGE_IDS) {
      const oldest = replayedMessageIds.values().next().value;
      if (oldest !== undefined) {
        replayedMessageIds.delete(oldest);
      }
    }
  };
  /**
   * Filters out historical replayed messages from unread slices so a subsequent real-time `@`
   * wakeup never spills days-old synced history into the agent's prompt.
   */
  const filterOutHistoricalReplays = (
    messages: GroupMessageRecord[],
    cursor?: { lastMessageId: number; updatedAt?: string } | null,
  ): GroupMessageRecord[] => {
    const cursorBaselineMs = (() => {
      if (!cursor || cursor.lastMessageId <= 0) return null;
      const cursorMsg = groupChatService.repository.getMessageById(cursor.lastMessageId);
      const cursorMsgMs = cursorMsg ? parseWakeupMessageTimestampMs(cursorMsg.createdAt) : null;
      if (cursorMsgMs !== null) return cursorMsgMs;
      return cursor.updatedAt ? parseWakeupMessageTimestampMs(cursor.updatedAt) : null;
    })();
    return messages.filter((msg) => {
      if (replayedMessageIds.has(msg.id)) {
        return false;
      }
      if (cursorBaselineMs !== null) {
        const msgCreatedMs = parseWakeupMessageTimestampMs(msg.createdAt);
        if (msgCreatedMs !== null && msgCreatedMs < cursorBaselineMs - REPLAY_CURSOR_SKEW_GRACE_MS) {
          return false;
        }
      }
      return true;
    });
  };
  // Keyed by `taskId` (task-level) or `taskId::sessionId` (session-level).
  const pendingWakeups = new Map<string, Set<string>>();
  // For non-owner members explicitly `@`mentioned by the boss in `'group'`, tracks exact message IDs
  // so workers receive ONLY the boss's `@` pings (not historical main-group chatter).
  const pendingMainGroupMentionIds = new Map<string, Set<number>>();
  // For project-scoped group chats (`project:*`), tracks exact triggering message IDs per `(wakeKey, channelId)`
  // so members receive ONLY the messages that actually triggered their wakeup rather than dumping unrelated history.
  const pendingProjectGroupTriggerIds = new Map<string, Set<number>>();
  const buildProjectTriggerKey = (wakeKey: string, channelId: string): string =>
    `${wakeKey}${WAKE_TARGET_SEP}${channelId}`;
  const flushInFlightKeys = new Set<string>();
  const wakeupFailureBackoff = new Map<string, { attempts: number; retryAfterMs: number }>();
  const wakeupDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const dmHopStates = new Map<string, DmHopWindowState>();
  const recentOnboardingDispatches = new Map<string, number>();
  // Queued onboarding wakeups deferred while a local agent's bound PTY is mid-turn.
  const pendingOnboardings = new Map<string, ProjectOnboardingWakeupInput>();
  let isStopped = false;
  let pollInFlight = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribeLifecycle: (() => void) | null = null;
  let unsubscribeMessageCreated: (() => void) | null = null;
  let unregisterHotPtyProtection: (() => void) | null = null;

  const deliveryConfirmation = createDeliveryConfirmationManager({
    groupChatService,
    dispatchPty,
    nudgePtyEnter,
    getPtySnapshot: dependencies.getPtySnapshot,
    hasCustomSnapshotProvider,
    listTaskPtySnapshots,
    listAllPtySnapshots,
    deliveryConfirmDelayMs,
    deliveryRetryDelayMs,
    deliveryInjectionPollMs,
    deliveryInjectionMaxWaitMs,
    isStopped: () => isStopped,
    now,
  });

  const pruneDmHopStates = (currentTime: number): void => {
    for (const [key, state] of dmHopStates.entries()) {
      if (currentTime - state.windowStartAt > agentDmHopWindowMs) {
        dmHopStates.delete(key);
      }
    }
    while (dmHopStates.size >= MAX_DM_HOP_STATES) {
      const oldestKey = dmHopStates.keys().next().value;
      if (oldestKey === undefined) break;
      dmHopStates.delete(oldestKey);
    }
  };

  const markChannelPending = (wakeKey: string, channelId: string): void => {
    let channels = pendingWakeups.get(wakeKey);
    if (!channels) {
      channels = new Set<string>();
      pendingWakeups.set(wakeKey, channels);
    }
    channels.add(channelId);
  };

  const clearChannelPending = (wakeKey: string, channelId: string): void => {
    const channels = pendingWakeups.get(wakeKey);
    if (!channels) return;
    channels.delete(channelId);
    if (channels.size === 0) {
      pendingWakeups.delete(wakeKey);
    }
  };

  /**
   * Emits a `system_fallback` group alert ONLY when a non-`_friday`, non-`plain-shell`
   * managed PTY crashes (abnormal exit with a non-zero exit code). Normal idle turns
   * and clean exits (`exitCode === 0` or null) deliberately stay silent to avoid noise.
   */
  const emitCrashAlertForPty = async (options: {
    ptyKey: string;
    taskId: string | null;
    provider: string;
    sessionId: string | null;
    recentOutput: string;
    turnStartedAt: number | null;
    eventType: 'turn_idle' | 'exit';
    exitCode?: number | null;
    signal?: number | null;
  }): Promise<boolean> => {
    if (!options.taskId || options.taskId === OWNER_TASK_ID) return false;
    if (options.provider === 'plain-shell') return false;
    if (options.eventType !== 'exit') return false;
    if (options.exitCode === undefined || options.exitCode === null || options.exitCode === 0) {
      return false;
    }

    const crashToken = `${options.ptyKey}:exit:${options.exitCode}:${options.turnStartedAt ?? 'none'}`;
    if (announcedCrashExits.has(crashToken)) {
      return false;
    }

    announcedCrashExits.add(crashToken);
    if (announcedCrashExits.size > 500) {
      const oldest = announcedCrashExits.values().next().value;
      if (oldest) announcedCrashExits.delete(oldest);
    }

    const excerpt = summarizeRecentOutput(options.recentOutput);
    const sessionTag = options.sessionId ? ` (${options.provider} · ${options.sessionId.slice(0, 8)})` : ` (${options.provider})`;
    const conclusion = `会话${sessionTag}异常退出（code=${options.exitCode}${options.signal != null ? `, signal=${options.signal}` : ''}），需要检查或介入。`;
    const content = excerpt ? `${conclusion}\n\n> 最近输出：${excerpt}` : conclusion;

    await groupChatService.postSystemFallback({
      channelId: MAIN_GROUP_CHANNEL_ID,
      taskId: options.taskId,
      sessionId: options.sessionId,
      provider: options.provider,
      conclusion,
      content,
      needsUserAttention: true,
    });
    return true;
  };

  const clearStaleAgentSessionIfInvalidOnExit = (event: ManagedPtyLifecycleEvent): void => {
    const output = event.recentOutput || '';
    const match = output.match(NO_CONVERSATION_FOUND_REGEX);
    if (!match) return;

    const invalidIds = new Set<string>();
    const addCandidate = (value?: string | null) => {
      const clean = value?.trim();
      if (clean) invalidIds.add(clean);
    };
    addCandidate(event.sessionId);
    addCandidate(match[1]);

    for (const invalidId of invalidIds) {
      clearedInvalidSessionIds.add(invalidId.toLowerCase());
      if (clearedInvalidSessionIds.size > 500) {
        const oldest = clearedInvalidSessionIds.values().next().value;
        if (oldest) clearedInvalidSessionIds.delete(oldest);
      }
    }

    const matchedAgentIds = new Set<string>();
    const mappedAgentId = ptyKeyToAgentId.get(event.ptyKey);
    if (mappedAgentId) {
      const mappedAgent = safeGetAgent(mappedAgentId);
      if (mappedAgent?.sessionId) {
        if (
          invalidIds.size === 0
          || [...invalidIds].some((id) => id.toLowerCase() === mappedAgent.sessionId?.trim().toLowerCase())
        ) {
          matchedAgentIds.add(mappedAgent.id);
        }
      }
    }

    for (const invalidId of invalidIds) {
      try {
        const bySession = agentsRepository.getAgentBySession?.(event.provider, invalidId, LOCAL_NODE_ID);
        if (bySession) {
          matchedAgentIds.add(bySession.id);
        }
      } catch {
        // Ignore repository lookup errors in isolated tests.
      }
    }

    if (invalidIds.size > 0 && typeof agentsRepository.listAgents === 'function') {
      try {
        const allAgents = agentsRepository.listAgents({ includeArchived: true });
        for (const agent of allAgents) {
          const agentSession = agent.sessionId?.trim().toLowerCase();
          if (!agentSession) continue;
          if (event.provider && agent.provider && agent.provider !== event.provider) continue;
          if ([...invalidIds].some((id) => id.toLowerCase() === agentSession)) {
            matchedAgentIds.add(agent.id);
          }
        }
      } catch {
        // Ignore repository list errors in isolated tests.
      }
    }

    for (const agentId of matchedAgentIds) {
      try {
        agentsRepository.updateAgent(agentId, { sessionId: null });
        broadcastAgentsUpdated(agentId);
        console.warn(
          `[WARN] GroupChat cleared invalid ${event.provider} session_id for agent=${agentId} after "No conversation found with session ID" exit (ptyKey=${event.ptyKey})`,
        );
      } catch (error) {
        console.warn(
          `[WARN] GroupChat failed to clear invalid session_id for agent=${agentId}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    for (const key of [...wakeupFailureBackoff.keys()]) {
      if (
        (event.taskId && (key === event.taskId || key.startsWith(`${event.taskId}${WAKE_TARGET_SEP}`)))
        || [...invalidIds].some((id) => key.toLowerCase().endsWith(`${WAKE_TARGET_SEP}${id.toLowerCase()}`))
      ) {
        wakeupFailureBackoff.delete(key);
      }
    }
  };

  const flushTaskWakeup = async (
    taskId: string,
    preferredChannelId?: string,
    pinnedSessionId?: string,
    agentId?: string,
  ): Promise<OwnerWakeupResult> => {
    const rawPinnedSession = pinnedSessionId?.trim() || undefined;
    const cleanAgentId = agentId?.trim() || undefined;
    const effectiveRawPinnedSession =
      rawPinnedSession && !clearedInvalidSessionIds.has(rawPinnedSession.toLowerCase())
        ? rawPinnedSession
        : undefined;
    const resolveAgentRecordForWakeup = (): CoordinatorAgentRecord | null => {
      if (cleanAgentId) {
        const direct = safeGetAgent(cleanAgentId);
        if (direct) return direct;
      }
      const localAgents = safeListLocalAgents();
      if (effectiveRawPinnedSession) {
        const pinnedLower = effectiveRawPinnedSession.toLowerCase();
        const bySession = localAgents.find(
          (agent) => agent.sessionId?.trim().toLowerCase() === pinnedLower,
        );
        if (bySession) return bySession;
      }
      if (taskId === OWNER_TASK_ID) {
        const localCoords = localAgents.filter((agent) =>
          isCoordinatorAgentId(agent.id, { role: agent.role, nodeId: LOCAL_NODE_ID }),
        );
        return localCoords.find((a) => a.id === OWNER_TASK_ID || a.id.endsWith('-high'))
          ?? localCoords[0]
          ?? null;
      }
      return null;
    };
    const agentRecord = resolveAgentRecordForWakeup();
    const cleanPinnedSession = effectiveRawPinnedSession || agentRecord?.sessionId?.trim() || undefined;
    const wakeKey = buildWakeTargetKey(taskId, effectiveRawPinnedSession, cleanAgentId);

    if (flushInFlightKeys.has(wakeKey)) {
      if (preferredChannelId) {
        markChannelPending(wakeKey, preferredChannelId);
      }
      return { status: 'queued_busy', pendingCount: 1 };
    }

    const activeBackoff = wakeupFailureBackoff.get(wakeKey);
    if (activeBackoff && now() < activeBackoff.retryAfterMs) {
      if (preferredChannelId) {
        markChannelPending(wakeKey, preferredChannelId);
      }
      return {
        status: 'queued_busy',
        pendingCount: pendingWakeups.get(wakeKey)?.size ?? 0,
      };
    }

    flushInFlightKeys.add(wakeKey);
    try {
      const readerId = getReaderIdForTarget(taskId, cleanPinnedSession, cleanAgentId);
      const pendingSet = pendingWakeups.get(wakeKey);
      const candidateChannels: string[] = [];
      if (preferredChannelId) {
        candidateChannels.push(preferredChannelId);
      }
      if (pendingSet) {
        for (const ch of pendingSet) {
          if (!candidateChannels.includes(ch)) {
            candidateChannels.push(ch);
          }
        }
      }
      if (candidateChannels.length === 0 && taskId === OWNER_TASK_ID && !effectiveRawPinnedSession && !cleanAgentId) {
        candidateChannels.push(MAIN_GROUP_CHANNEL_ID);
      }

      const filterOutSelfMessages = (messages: GroupMessageRecord[]): GroupMessageRecord[] =>
        messages.filter((msg) => {
          if (!cleanPinnedSession && !cleanAgentId && taskId === OWNER_TASK_ID && msg.senderType === 'owner') return false;
          if (
            msg.nodeId === LOCAL_NODE_ID
            && msg.taskId === taskId
            && (msg.senderType === 'owner' || msg.senderType === 'member')
          ) {
            if (cleanPinnedSession) {
              // Session-scoped DM/project wakeup: ONLY exclude messages sent by this exact sessionId
              // so sibling parallel sessions under the same task can chat cleanly.
              if (msg.sessionId?.toLowerCase() === cleanPinnedSession.toLowerCase()) return false;
            } else if (cleanAgentId) {
              // Sessionless agent (not yet launched): cannot have authored any prior session messages.
              return true;
            } else {
              return false;
            }
          }
          return true;
        });

      let selectedChannelId: string | null = null;
      let unread: GroupMessageRecord[] = [];
      let selectedProjectSkippedBackgroundCount = 0;
      let selectedProjectHasEarlierHistory = false;
      let selectedDmSkippedEarlierCount = 0;
      let selectedDmHasEarlierHistory = false;
      for (const ch of candidateChannels) {
        const isMainGroupNonOwner = ch === MAIN_GROUP_CHANNEL_ID && taskId !== OWNER_TASK_ID;
        const isMainGroupPinnedOwner =
          ch === MAIN_GROUP_CHANNEL_ID && taskId === OWNER_TASK_ID && Boolean(cleanPinnedSession || cleanAgentId);
        let list: GroupMessageRecord[];
        let projectSkippedCount = 0;
        let projectHasEarlierHistory = false;
        let dmSkippedEarlierCount = 0;
        let dmHasEarlierHistory = false;
        if (isMainGroupNonOwner) {
          const mentionIds = pendingMainGroupMentionIds.get(wakeKey);
          if (!mentionIds || mentionIds.size === 0) {
            list = [];
          } else {
            const loaded: GroupMessageRecord[] = [];
            for (const msgId of [...mentionIds].sort((a, b) => a - b)) {
              const found = groupChatService.repository.getMessageById(msgId);
              if (found && found.channelId === MAIN_GROUP_CHANNEL_ID && found.senderType === 'user') {
                loaded.push(found);
              } else {
                mentionIds.delete(msgId);
              }
            }
            if (mentionIds.size === 0) pendingMainGroupMentionIds.delete(wakeKey);
            list = loaded;
          }
        } else if (isMainGroupPinnedOwner) {
          // Prefer exact triggering main-group mention IDs (user/member/peer-Friday/system_fallback)
          // merged with recent OWNER_READER_ID unread context so the targeted coordinator never misses a ping
          // and never gets woken on its own self-messages.
          const ownerCursor = groupChatService.repository.getCursor(OWNER_READER_ID, MAIN_GROUP_CHANNEL_ID);
          const unreadFromOwnerCursor = filterOutHistoricalReplays(
            groupChatService.repository.listUnreadForReader(OWNER_READER_ID, {
              channelId: MAIN_GROUP_CHANNEL_ID,
              excludeSenderTypes: ['owner'],
              limit: 50,
            }),
            ownerCursor,
          );
          const mergedById = new Map<number, GroupMessageRecord>();
          const mentionIds = pendingMainGroupMentionIds.get(wakeKey);
          if (mentionIds && mentionIds.size > 0) {
            for (const msg of unreadFromOwnerCursor) {
              mergedById.set(msg.id, msg);
            }
            for (const msgId of [...mentionIds]) {
              if (mergedById.has(msgId)) continue;
              const found = groupChatService.repository.getMessageById(msgId);
              const isSelfOwnerMessage = Boolean(
                found
                && found.senderType === 'owner'
                && found.nodeId === LOCAL_NODE_ID
                && (!cleanPinnedSession
                  || found.sessionId?.toLowerCase() === cleanPinnedSession.toLowerCase()),
              );
              if (found && found.channelId === MAIN_GROUP_CHANNEL_ID && !isSelfOwnerMessage) {
                mergedById.set(found.id, found);
              } else {
                mentionIds.delete(msgId);
              }
            }
            if (mentionIds.size === 0) pendingMainGroupMentionIds.delete(wakeKey);
          } else {
            for (const msg of unreadFromOwnerCursor) {
              mergedById.set(msg.id, msg);
            }
          }
          list = [...mergedById.values()].sort((a, b) => a.id - b.id);
        } else {
          const isProjectCh = isProjectGroupChannelId(ch);
          const isDmCh = ch !== MAIN_GROUP_CHANNEL_ID && !isProjectCh;
          const projectTriggerKey = isProjectCh ? buildProjectTriggerKey(wakeKey, ch) : '';
          if (isProjectCh) {
            const latestProjectChannel =
              groupChatService.getChannelWithLiveParticipants?.(ch)
              ?? groupChatService.repository.getChannelById(ch);
            if (!latestProjectChannel || !isTargetStillInProjectChannel(latestProjectChannel, taskId, cleanPinnedSession, cleanAgentId)) {
              pendingProjectGroupTriggerIds.delete(projectTriggerKey);
              clearChannelPending(wakeKey, ch);
              continue;
            }
            const projectRef = resolveProjectChannelRef(latestProjectChannel);
            if (projectRef && projectRef.projectNodeId === LOCAL_NODE_ID && typeof tasksService.listTaskMembers === 'function') {
              try {
                const activeMembers = await tasksService.listTaskMembers(projectRef.projectId, { includeUnbound: false });
                const stillActiveMember = activeMembers.some((member) => {
                  if (cleanAgentId) {
                    return member.agentId === cleanAgentId;
                  }
                  const memberSession = member.agent?.sessionId?.trim().toLowerCase() || '';
                  if (cleanPinnedSession && memberSession) {
                    return memberSession === cleanPinnedSession.toLowerCase();
                  }
                  if (taskId === OWNER_TASK_ID) {
                    return isCoordinatorAgentId(member.agentId, {
                      role: member.agent?.role,
                      nodeId: member.agentNodeId,
                    });
                  }
                  return member.agentId === taskId || (!cleanPinnedSession && !memberSession);
                });
                if (!stillActiveMember) {
                  pendingProjectGroupTriggerIds.delete(projectTriggerKey);
                  clearChannelPending(wakeKey, ch);
                  continue;
                }
              } catch {
                // If task no longer exists or is synthetic in isolated unit tests, rely on latestProjectChannel.participants above.
              }
            }
          }

          const recordedTriggerIds = isProjectCh ? pendingProjectGroupTriggerIds.get(projectTriggerKey) : undefined;
          if (isProjectCh && recordedTriggerIds && recordedTriggerIds.size > 0) {
            const loadedTriggers: GroupMessageRecord[] = [];
            for (const msgId of [...recordedTriggerIds].sort((a, b) => a - b)) {
              const found = groupChatService.repository.getMessageById(msgId);
              if (found && found.channelId === ch && found.senderType !== 'system') {
                loadedTriggers.push(found);
              } else {
                recordedTriggerIds.delete(msgId);
              }
            }
            if (recordedTriggerIds.size === 0) {
              pendingProjectGroupTriggerIds.delete(projectTriggerKey);
            }
            list = filterOutSelfMessages(loadedTriggers);
            if (list.length > 0) {
              const earliestTriggerId = list[0].id;
              const readerCursor = groupChatService.repository.getCursor(readerId, ch);
              projectSkippedCount = groupChatService.repository.countChannelMessages({
                channelId: ch,
                afterId: readerCursor.lastMessageId,
                beforeId: earliestTriggerId,
                excludeSenderTypes: ['system'],
              });
              projectHasEarlierHistory =
                projectSkippedCount > 0
                || groupChatService.repository.countChannelMessages({
                  channelId: ch,
                  beforeId: earliestTriggerId,
                  excludeSenderTypes: ['system'],
                }) > 0;
            }
          } else if (isDmCh && groupChatService.repository.getCursor(readerId, ch).lastMessageId <= 0) {
            // Cursorless initial DM wakeup: avoid dumping up to 50 stale historical messages.
            // Pull the most recent slice, exclude replayed history, and keep only the recent trigger window
            // (within 10 minutes of the latest message, at most 8 messages, at least the latest 1).
            const recentDmPage = groupChatService.repository.listMessages({
              channelId: ch,
              limit: 50,
            });
            const filteredRecent = filterOutHistoricalReplays(
              filterOutSelfMessages(recentDmPage.messages),
              null,
            );
            list = selectInitialDmWakeupWindow(filteredRecent);
            if (list.length > 0) {
              dmSkippedEarlierCount = groupChatService.repository.countChannelMessages({
                channelId: ch,
                beforeId: list[0].id,
              });
              dmHasEarlierHistory = dmSkippedEarlierCount > 0;
            }
          } else {
            const readerCursor = groupChatService.repository.getCursor(readerId, ch);
            const rawList = filterOutHistoricalReplays(
              filterOutSelfMessages(
                groupChatService.repository.listUnreadForReader(readerId, {
                  channelId: ch,
                  excludeSenderTypes: isProjectCh
                    ? (
                      !cleanPinnedSession && !cleanAgentId && taskId === OWNER_TASK_ID
                        ? ['owner', 'system']
                        : ['system']
                    )
                    : (!cleanPinnedSession && !cleanAgentId && taskId === OWNER_TASK_ID ? ['owner'] : []),
                  excludeSenderTaskId: cleanPinnedSession || cleanAgentId ? null : taskId,
                  limit: 50,
                }),
              ),
              readerCursor,
            );
            list = rawList;
            if (isProjectCh && list.length > 0) {
              projectHasEarlierHistory =
                groupChatService.repository.countChannelMessages({
                  channelId: ch,
                  beforeId: list[0].id,
                  excludeSenderTypes: ['system'],
                }) > 0;
            }
          }
        }
        if (list.length > 0) {
          selectedChannelId = ch;
          unread = list;
          selectedProjectSkippedBackgroundCount = projectSkippedCount;
          selectedProjectHasEarlierHistory = projectHasEarlierHistory;
          selectedDmSkippedEarlierCount = dmSkippedEarlierCount;
          selectedDmHasEarlierHistory = dmHasEarlierHistory;
          break;
        }
        clearChannelPending(wakeKey, ch);
      }

      if (!selectedChannelId || unread.length === 0) {
        return { status: 'no_unread' };
      }

      const task = await tasksService.readTask(taskId);
      if (!task && !agentRecord) {
        clearChannelPending(wakeKey, selectedChannelId);
        return { status: 'skipped_no_target', pendingCount: unread.length };
      }

      // For an agent-scoped wakeup whose agent has NO `sessionId` yet (e.g. brand-new ADAS PM
      // or an unbound agent not yet attached to any project), strictly NEVER borrow another
      // project member's live PTY or bound session under the same `taskId`!
      const isUnboundAgentLaunch = Boolean(cleanAgentId && !cleanPinnedSession);
      const taskSessions = task?.sessions ?? [];
      const knownSessions = [...taskSessions];
      if (
        cleanPinnedSession
        && isDispatchProvider(agentRecord?.provider)
        && !knownSessions.some((session) => session.id.toLowerCase() === cleanPinnedSession.toLowerCase())
      ) {
        knownSessions.push({ id: cleanPinnedSession, provider: agentRecord.provider });
      }
      const relevantSnapshots: ManagedPtyStatusSnapshot[] = [];
      if (!isUnboundAgentLaunch) {
        const seenPtyKeys = new Set<string>();
        const pushUniqueSnapshots = (snapshots: readonly ManagedPtyStatusSnapshot[]) => {
          for (const snapshot of snapshots) {
            if (cleanPinnedSession && snapshot.sessionId?.toLowerCase() !== cleanPinnedSession.toLowerCase()) {
              continue;
            }
            const dedupeKey = snapshot.ptyKey || `${snapshot.taskId ?? ''}:${snapshot.provider}:${snapshot.sessionId ?? ''}`;
            if (seenPtyKeys.has(dedupeKey)) continue;
            seenPtyKeys.add(dedupeKey);
            relevantSnapshots.push(snapshot);
          }
        };
        pushUniqueSnapshots(listTaskPtySnapshots(taskId, knownSessions));
        if (cleanPinnedSession && !relevantSnapshots.some((snapshot) => snapshot.alive)) {
          // Fallback scan across ALL managed PTYs by exact sessionId so a browser-opened live terminal
          // (which may lack a `taskId` tag) is 100% matched and reused instead of spawning a new process.
          pushUniqueSnapshots(listAllPtySnapshots());
        }
      }

      // Defer wakeup whenever the targeted PTY (or task for task-level DM) is mid-turn or user is typing.
      const busyOrTypingSnapshot = relevantSnapshots.find(
        (snapshot) => snapshot.alive && (snapshot.busy || snapshot.state === 'running' || snapshot.userTypingActive),
      );
      if (busyOrTypingSnapshot) {
        markChannelPending(wakeKey, selectedChannelId);
        return { status: 'queued_busy', pendingCount: unread.length };
      }

      const idleLiveSnapshot = relevantSnapshots.find(
        (snapshot) =>
          snapshot.alive
          && !snapshot.busy
          && !snapshot.userTypingActive
          && !snapshot.externalLockDetected
          && isDispatchProvider(snapshot.provider),
      );
      const boundSession = isUnboundAgentLaunch
        ? undefined
        : cleanPinnedSession
          ? knownSessions.find(
              (session) =>
                session.id.toLowerCase() === cleanPinnedSession.toLowerCase()
                && isDispatchProvider(session.provider),
            )
          : knownSessions.find((session) => isDispatchProvider(session.provider));

      const isProjectGroupChannel = isProjectGroupChannelId(selectedChannelId);
      const isDmChannel = selectedChannelId !== MAIN_GROUP_CHANNEL_ID && !isProjectGroupChannel;
      const isMainGroupMemberMention = selectedChannelId === MAIN_GROUP_CHANNEL_ID && taskId !== OWNER_TASK_ID;
      const isMainGroupPinnedOwner =
        selectedChannelId === MAIN_GROUP_CHANNEL_ID && taskId === OWNER_TASK_ID && Boolean(cleanPinnedSession || cleanAgentId);
      const agentDefaultProvider = isDispatchProvider(agentRecord?.provider) ? agentRecord.provider : null;
      const dbSessionProvider = !isUnboundAgentLaunch && cleanPinnedSession
        ? safeResolveSessionProvider(cleanPinnedSession)
        : null;
      const targetProvider: DispatchProvider | null = idleLiveSnapshot && isDispatchProvider(idleLiveSnapshot.provider)
        ? idleLiveSnapshot.provider
        : boundSession && isDispatchProvider(boundSession.provider)
          ? boundSession.provider
          : agentDefaultProvider
            ?? dbSessionProvider
            ?? (isDmChannel || isProjectGroupChannel || isMainGroupMemberMention || isMainGroupPinnedOwner ? 'agy' : null);
      const targetSessionId = isUnboundAgentLaunch
        ? undefined
        : (cleanPinnedSession ?? idleLiveSnapshot?.sessionId ?? boundSession?.id ?? undefined);

      if (!targetProvider) {
        clearChannelPending(wakeKey, selectedChannelId);
        return { status: 'skipped_no_target', pendingCount: unread.length };
      }

      let latestProjectChannelRecord: GroupChannelRecord | null = null;
      if (isProjectGroupChannel) {
        const initialProjectChannel =
          groupChatService.getChannelWithLiveParticipants?.(selectedChannelId)
          ?? groupChatService.repository.getChannelById(selectedChannelId);
        if (
          initialProjectChannel?.participants.some(
            (participant) => participant.kind !== 'user' && participant.nodeId !== LOCAL_NODE_ID,
          )
        ) {
          await groupChatService.refreshRemoteAgentAvatars?.({ timeoutMs: 800 }).catch(() => undefined);
        }
        const liveProjectChannel =
          groupChatService.getChannelWithLiveParticipants?.(selectedChannelId)
          ?? groupChatService.repository.getChannelById(selectedChannelId);
        latestProjectChannelRecord = liveProjectChannel
          ? (groupChatService.hydrateChannelRecord?.(liveProjectChannel) ?? liveProjectChannel)
          : null;
      }
      const projectChannelTitle = isProjectGroupChannel
        ? (latestProjectChannelRecord?.title || selectedChannelId)
        : '';
      let projectContextTask: WorkbenchTaskRecord | null = null;
      if (isProjectGroupChannel) {
        const projectRef = resolveProjectChannelRef(latestProjectChannelRecord ?? { id: selectedChannelId });
        if (projectRef && projectRef.projectId !== taskId && projectRef.projectNodeId === LOCAL_NODE_ID) {
          projectContextTask = await tasksService.readTask(projectRef.projectId).catch(() => null);
        }
        if (!projectContextTask) {
          projectContextTask = task;
        }
      }
      const hydratedUnread = typeof groupChatService.hydrateMessageRecord === 'function'
        ? unread.map((msg) => groupChatService.hydrateMessageRecord(msg))
        : unread;
      const promptNowMs = now();
      const prompt = !isDmChannel && !isProjectGroupChannel && taskId === OWNER_TASK_ID
        ? buildOwnerWakeupPrompt(hydratedUnread, { targetSessionId: cleanPinnedSession, nowMs: promptNowMs })
        : isMainGroupMemberMention
          ? buildMainGroupUserMentionPrompt({
              targetTaskId: taskId,
              targetSessionId: cleanPinnedSession,
              messages: hydratedUnread,
              nowMs: promptNowMs,
            })
          : isProjectGroupChannel
            ? buildProjectGroupWakeupPrompt({
                channelId: selectedChannelId,
                channelTitle: projectChannelTitle,
                targetTaskId: taskId,
                targetSessionId: cleanPinnedSession,
                projectDir: projectContextTask?.taskDir ?? null,
                repos: projectContextTask?.repos ?? [],
                participants: latestProjectChannelRecord?.participants ?? [],
                messages: hydratedUnread,
                skippedBackgroundCount: selectedProjectSkippedBackgroundCount,
                hasEarlierHistory: selectedProjectHasEarlierHistory,
                nowMs: promptNowMs,
              })
            : buildDmWakeupPrompt({
                channelId: selectedChannelId,
                targetTaskId: taskId,
                targetSessionId: cleanPinnedSession,
                messages: hydratedUnread,
                skippedEarlierCount: selectedDmSkippedEarlierCount,
                hasEarlierHistory: selectedDmHasEarlierHistory,
                nowMs: promptNowMs,
              });
      const cwd = cleanAgentId || !task
        ? resolveAgentLaunchCwd(agentRecord, task, workbenchRoot, { isNewSession: !targetSessionId })
        : resolveTaskLaunchCwd(task, workbenchRoot, { isNewSession: !targetSessionId });
      const maxMessageId = unread[unread.length - 1].id;
      const baselineMessageId = Math.max(
        maxMessageId,
        groupChatService.repository.getLatestMessageId(selectedChannelId),
      );
      const parsedBaselineAgyMs = idleLiveSnapshot?.agySummary?.lastModifiedAt
        ? Date.parse(idleLiveSnapshot.agySummary.lastModifiedAt)
        : Number.NaN;
      const baselineAgyLastModifiedMs = Number.isFinite(parsedBaselineAgyMs) ? parsedBaselineAgyMs : null;
      const baselineClaudeStatusUpdatedAt =
        typeof idleLiveSnapshot?.claudeStatusUpdatedAt === 'number'
        && Number.isFinite(idleLiveSnapshot.claudeStatusUpdatedAt)
          ? idleLiveSnapshot.claudeStatusUpdatedAt
          : null;

      let lastPersistedSessionId: string | null = null;
      let activeDeliveryConfirmation: PendingDeliveryConfirmation | null = null;
      const persistNewlyBoundSession = (boundId: string, boundProvider: DispatchProvider): void => {
        const cleanBoundId = boundId.trim();
        if (cleanBoundId && activeDeliveryConfirmation) {
          activeDeliveryConfirmation.sessionId = cleanBoundId;
        }
        if (!cleanBoundId || lastPersistedSessionId === cleanBoundId) return;
        lastPersistedSessionId = cleanBoundId;

        // SSOT (`workbench_agents`): persist newly bound sessions exclusively onto `workbench_agents.session_id`
        // without dual-writing legacy `workbench_task_sessions`.
        let targetAgentId = cleanAgentId;
        if (!targetAgentId) {
          const directAgent = safeGetAgent(taskId);
          if (directAgent) {
            targetAgentId = directAgent.id;
          } else if (taskId === OWNER_TASK_ID) {
            const localCoords = safeListLocalAgents().filter((a) =>
              isCoordinatorAgentId(a.id, { role: a.role, nodeId: LOCAL_NODE_ID }),
            );
            const matchedCoord =
              localCoords.find((a) => a.id === OWNER_TASK_ID || a.id.endsWith('-high'))
              ?? localCoords[0];
            targetAgentId = matchedCoord?.id;
          }
        }

        if (targetAgentId) {
          const updatedAgent = safeUpdateAgentSession(targetAgentId, cleanBoundId, boundProvider);
          groupChatService.bindAgentSessionInProjectChannels?.({
            agentId: targetAgentId,
            sessionId: cleanBoundId,
            taskId,
            name: updatedAgent?.name ?? agentRecord?.name ?? null,
          });
          // Mirror cursor onto the new session readerId so the next wakeup does not replay this triggering message.
          groupChatService.repository.setCursor(
            buildSessionParticipantKey(LOCAL_NODE_ID, taskId, cleanBoundId),
            maxMessageId,
            selectedChannelId,
          );
        }
      };

      const dispatchRequestedAt = now();
      const dispatchAgentId = cleanAgentId || agentRecord?.id;
      const result = dispatchPty({
        taskId,
        ...(dispatchAgentId ? { agentId: dispatchAgentId } : {}),
        provider: targetProvider,
        sessionId: targetSessionId,
        cwd,
        prompt,
        onSessionBound: (boundId) => {
          persistNewlyBoundSession(boundId, targetProvider);
        },
      });

      if (result.status === 'busy') {
        markChannelPending(wakeKey, selectedChannelId);
        return { status: 'queued_busy', pendingCount: unread.length };
      }

      if (cleanAgentId && result.ptyKey) {
        ptyKeyToAgentId.set(result.ptyKey, cleanAgentId);
      }

      const sessionIdChanged = Boolean(
        result.sessionId
        && targetSessionId
        && result.sessionId.toLowerCase() !== targetSessionId.toLowerCase(),
      );
      if (result.sessionId && (!boundSession || isUnboundAgentLaunch || sessionIdChanged)) {
        persistNewlyBoundSession(result.sessionId, result.provider);
      }

      const cursorReaderId = isMainGroupPinnedOwner ? OWNER_READER_ID : readerId;
      if (isProjectGroupChannel) {
        const triggerKey = buildProjectTriggerKey(wakeKey, selectedChannelId);
        const triggerIds = pendingProjectGroupTriggerIds.get(triggerKey);
        if (triggerIds) {
          for (const delivered of unread) {
            triggerIds.delete(delivered.id);
          }
          if (triggerIds.size === 0) {
            pendingProjectGroupTriggerIds.delete(triggerKey);
            groupChatService.repository.setCursor(cursorReaderId, baselineMessageId, selectedChannelId);
            clearChannelPending(wakeKey, selectedChannelId);
          } else {
            groupChatService.repository.setCursor(cursorReaderId, maxMessageId, selectedChannelId);
            markChannelPending(wakeKey, selectedChannelId);
          }
        } else {
          groupChatService.repository.setCursor(cursorReaderId, baselineMessageId, selectedChannelId);
          clearChannelPending(wakeKey, selectedChannelId);
        }
      } else if (isMainGroupMemberMention || isMainGroupPinnedOwner) {
        groupChatService.repository.setCursor(cursorReaderId, maxMessageId, selectedChannelId);
        const mentionIds = pendingMainGroupMentionIds.get(wakeKey);
        if (mentionIds) {
          for (const delivered of unread) {
            mentionIds.delete(delivered.id);
          }
          if (mentionIds.size === 0) {
            pendingMainGroupMentionIds.delete(wakeKey);
            clearChannelPending(wakeKey, selectedChannelId);
          } else {
            markChannelPending(wakeKey, selectedChannelId);
          }
        } else {
          clearChannelPending(wakeKey, selectedChannelId);
        }
      } else {
        const updatedCursor = groupChatService.repository.setCursor(cursorReaderId, maxMessageId, selectedChannelId);
        const remainingUnread = filterOutHistoricalReplays(
          filterOutSelfMessages(
            groupChatService.repository.listUnreadForReader(readerId, {
              channelId: selectedChannelId,
              excludeSenderTypes: !cleanPinnedSession && !cleanAgentId && taskId === OWNER_TASK_ID ? ['owner'] : [],
              excludeSenderTaskId: cleanPinnedSession || cleanAgentId ? null : taskId,
              limit: 1,
            }),
          ),
          updatedCursor,
        );
        if (remainingUnread.length > 0) {
          markChannelPending(wakeKey, selectedChannelId);
        } else {
          clearChannelPending(wakeKey, selectedChannelId);
        }
      }

      const effectiveDispatchedSessionId = result.sessionId || targetSessionId;
      activeDeliveryConfirmation = deliveryConfirmation.schedule({
        wakeKey,
        taskId,
        channelId: selectedChannelId,
        provider: result.provider,
        sessionId: effectiveDispatchedSessionId ?? null,
        ptyKey: result.ptyKey,
        cwd,
        prompt,
        dispatchStatus: result.status,
        dispatchedAt: result.dispatchedAt ?? dispatchRequestedAt,
        pendingInjection: result.pendingInjection,
        baselineMessageId,
        baselineAgyLastModifiedMs,
        baselineClaudeStatusUpdatedAt,
        onSessionBound: (boundId) => {
          persistNewlyBoundSession(boundId, result.provider);
        },
      });
      wakeupFailureBackoff.delete(wakeKey);
      return {
        status: 'dispatched',
        deliveredCount: unread.length,
        maxMessageId,
        dispatchStatus: result.status,
        taskId,
        ...(effectiveDispatchedSessionId ? { sessionId: effectiveDispatchedSessionId } : {}),
        channelId: selectedChannelId,
      };
    } catch (error) {
      const prevAttempts = wakeupFailureBackoff.get(wakeKey)?.attempts ?? 0;
      const nextAttempts = prevAttempts + 1;
      const backoffMs = Math.min(
        WAKEUP_FAILURE_BACKOFF_MAX_MS,
        WAKEUP_FAILURE_BACKOFF_INITIAL_MS * Math.pow(2, Math.min(nextAttempts - 1, 6)),
      );
      wakeupFailureBackoff.set(wakeKey, {
        attempts: nextAttempts,
        retryAfterMs: now() + backoffMs,
      });
      console.warn(
        `[WARN] GroupChat wakeup failed for target ${wakeKey} (backoff ${backoffMs}ms):`,
        error instanceof Error ? error.message : String(error),
      );
      return { status: 'skipped_no_target', pendingCount: 0 };
    } finally {
      flushInFlightKeys.delete(wakeKey);
    }
  };

  const flushOwnerWakeup = (): Promise<OwnerWakeupResult> =>
    flushTaskWakeup(OWNER_TASK_ID, MAIN_GROUP_CHANNEL_ID);

  const scheduleTargetWakeup = (target: DmWakeTarget, channelId: string): void => {
    const wakeKey = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
    markChannelPending(wakeKey, channelId);
    if (wakeupDebounceMs <= 0) {
      void flushTaskWakeup(target.taskId, channelId, target.sessionId, target.agentId);
      return;
    }
    const existingTimer = wakeupDebounceTimers.get(wakeKey);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const timer = setTimeout(() => {
      wakeupDebounceTimers.delete(wakeKey);
      void flushTaskWakeup(target.taskId, undefined, target.sessionId, target.agentId);
    }, wakeupDebounceMs);
    timer.unref?.();
    wakeupDebounceTimers.set(wakeKey, timer);
  };

  const checkAndUpdateAgentDmLoopGuard = (
    message: GroupMessageRecord,
    channel: GroupChannelRecord,
  ): { allowed: boolean } => {
    if (!isAgentToAgentDm(channel)) {
      return { allowed: true };
    }

    // Human or coordinator intervention always resets the loop circuit breaker.
    if (message.senderType === 'user' || message.senderType === 'owner') {
      dmHopStates.delete(channel.id);
      return { allowed: true };
    }

    if (message.senderType !== 'member') {
      return { allowed: true };
    }

    const currentTime = now();
    let state = dmHopStates.get(channel.id);
    if (!state || currentTime - state.windowStartAt > agentDmHopWindowMs) {
      pruneDmHopStates(currentTime);
      state = { hops: 0, windowStartAt: currentTime, paused: false };
      dmHopStates.set(channel.id, state);
    }

    state.hops += 1;
    if (state.hops <= maxAgentDmHops) {
      return { allowed: true };
    }

    if (!state.paused) {
      state.paused = true;
      const participantsLabel = channel.participants.map((p) => p.label).join(' ↔ ') || channel.title;
      void groupChatService
        .postSystemFallback({
          channelId: MAIN_GROUP_CHANNEL_ID,
          content: `@${OWNER_DISPLAY_NAME} 单聊「${participantsLabel}」（${channel.id}）在短时间内连续自动互相唤醒已达上限（${maxAgentDmHops} 轮），已自动暂停该单聊自动唤醒以防止死循环，请查看并决定是否介入或继续推进。`,
          mentions: [resolveLocalCoordinatorMentionId()],
          needsUserAttention: false,
        })
        .catch((error: unknown) => {
          console.warn('[WARN] GroupChat failed to post DM loop circuit-breaker alert:', error);
        });
    }

    return { allowed: false };
  };

  const dispatchLocalProjectOnboarding = async (
    input: ProjectOnboardingWakeupInput,
  ): Promise<ProjectOnboardingWakeupResult> => {
    const cleanProjectId = input.projectId.trim();
    const cleanAgentId = input.agentId.trim();
    const agentRecord = safeGetAgent(cleanAgentId);
    const pinnedSessionId = agentRecord?.sessionId?.trim() || undefined;
    const onboardingKey = buildWakeTargetKey(cleanProjectId, pinnedSessionId, cleanAgentId);

    const task = await tasksService.readTask(cleanProjectId).catch(() => null);
    if (task && (task.parentId || task.status === 'archived')) {
      pendingOnboardings.delete(onboardingKey);
      return { status: 'skipped', reason: 'subtask_or_archived' };
    }

    const isUnboundAgentLaunch = !pinnedSessionId;
    const matchingSnapshots: ManagedPtyStatusSnapshot[] = [];
    if (pinnedSessionId) {
      const seenKeys = new Set<string>();
      const pushMatching = (snapshots: ManagedPtyStatusSnapshot[]) => {
        for (const snapshot of snapshots) {
          if (snapshot.sessionId?.toLowerCase() !== pinnedSessionId.toLowerCase()) continue;
          const k = snapshot.ptyKey || `${snapshot.taskId}:${snapshot.provider}:${snapshot.sessionId}`;
          if (seenKeys.has(k)) continue;
          seenKeys.add(k);
          matchingSnapshots.push(snapshot);
        }
      };
      pushMatching(listAllPtySnapshots());
      if (task) {
        pushMatching(listTaskPtySnapshots(cleanProjectId, task.sessions ?? []));
      }
    }

    const busyOrTypingSnapshot = matchingSnapshots.find(
      (snapshot) => snapshot.alive && (snapshot.busy || snapshot.state === 'running' || snapshot.userTypingActive),
    );
    if (busyOrTypingSnapshot) {
      pendingOnboardings.set(onboardingKey, input);
      return { status: 'queued_busy', agentId: cleanAgentId, projectId: cleanProjectId };
    }

    const idleLiveSnapshot = matchingSnapshots.find(
      (snapshot) =>
        snapshot.alive
        && !snapshot.busy
        && !snapshot.userTypingActive
        && !snapshot.externalLockDetected
        && isDispatchProvider(snapshot.provider),
    );
    const boundSession = !isUnboundAgentLaunch && task
      ? (task.sessions ?? []).find(
          (session) =>
            session.id.toLowerCase() === pinnedSessionId.toLowerCase()
            && isDispatchProvider(session.provider),
        )
      : undefined;
    const agentDefaultProvider = isDispatchProvider(agentRecord?.provider) ? agentRecord.provider : null;
    const dbSessionProvider = !isUnboundAgentLaunch && pinnedSessionId
      ? safeResolveSessionProvider(pinnedSessionId)
      : null;
    const targetProvider: DispatchProvider =
      idleLiveSnapshot && isDispatchProvider(idleLiveSnapshot.provider)
        ? idleLiveSnapshot.provider
        : boundSession && isDispatchProvider(boundSession.provider)
          ? boundSession.provider
          : agentDefaultProvider ?? dbSessionProvider ?? 'agy';
    const targetSessionId = isUnboundAgentLaunch ? undefined : pinnedSessionId;
    const dispatchTaskId = idleLiveSnapshot?.taskId?.trim() || cleanProjectId;
    const prompt = buildProjectOnboardingPrompt({
      ...input,
      projectTitle: input.projectTitle.trim() || task?.title || cleanProjectId,
      projectDir: input.projectDir?.trim() || task?.taskDir || null,
      repos: input.repos && input.repos.length > 0 ? input.repos : (task?.repos ?? []),
    });
    const cwd = task
      ? resolveAgentLaunchCwd(agentRecord, task, workbenchRoot, { isNewSession: !targetSessionId })
      : (agentRecord?.launchCwd?.trim() || agentRecord?.workspaceDir?.trim() || path.resolve(workbenchRoot));

    let lastPersistedSessionId: string | null = null;
    const persistBoundSession = (boundId: string, boundProvider: DispatchProvider): void => {
      const cleanBoundId = boundId.trim();
      if (!cleanBoundId || lastPersistedSessionId === cleanBoundId) return;
      lastPersistedSessionId = cleanBoundId;
      // SSOT (`workbench_agents`): persist onboarding session directly on `workbench_agents.session_id`.
      const updatedAgent = safeUpdateAgentSession(cleanAgentId, cleanBoundId, boundProvider);
      groupChatService.bindAgentSessionInProjectChannels?.({
        agentId: cleanAgentId,
        sessionId: cleanBoundId,
        taskId: cleanProjectId,
        name: updatedAgent?.name ?? agentRecord?.name ?? null,
      });
    };

    const result = dispatchPty({
      taskId: dispatchTaskId,
      agentId: cleanAgentId,
      provider: targetProvider,
      sessionId: targetSessionId,
      cwd,
      prompt,
      onSessionBound: (boundId) => {
        persistBoundSession(boundId, targetProvider);
      },
    });

    if (result.status === 'busy') {
      pendingOnboardings.set(onboardingKey, input);
      return { status: 'queued_busy', agentId: cleanAgentId, projectId: cleanProjectId };
    }

    pendingOnboardings.delete(onboardingKey);
    if (result.ptyKey) {
      ptyKeyToAgentId.set(result.ptyKey, cleanAgentId);
    }
    const onboardingSessionChanged = Boolean(
      result.sessionId
      && targetSessionId
      && result.sessionId.toLowerCase() !== targetSessionId.toLowerCase(),
    );
    if (result.sessionId && (isUnboundAgentLaunch || !boundSession || onboardingSessionChanged)) {
      persistBoundSession(result.sessionId, result.provider);
    }

    const effectiveSessionId = result.sessionId || targetSessionId;
    return {
      status: 'dispatched',
      dispatchStatus: result.status,
      agentId: cleanAgentId,
      projectId: cleanProjectId,
      ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
    };
  };

  /**
   * Wakes (or launches) an agent newly bound to a project so it reads the project's docs,
   * writes key context into its `memory.md`, and posts a brief 1-2 sentence check-in in the project group.
   */
  const wakeAgentForProjectOnboarding = async (
    input: ProjectOnboardingWakeupInput,
  ): Promise<ProjectOnboardingWakeupResult> => {
    const cleanProjectId = input.projectId?.trim() || '';
    const cleanAgentId = input.agentId?.trim() || '';
    const rawChannelId = input.projectChannelId?.trim() || '';
    const existingProjectChannel =
      (rawChannelId ? groupChatService.repository.getChannelById(rawChannelId) : null)
      ?? (cleanProjectId ? groupChatService.repository.findProjectChannel(LOCAL_NODE_ID, cleanProjectId) : null);
    const cleanChannelId =
      existingProjectChannel?.id
      || rawChannelId
      || (cleanProjectId ? `project:${LOCAL_NODE_ID}:${cleanProjectId}` : '');
    if (!cleanProjectId || !cleanAgentId) {
      return { status: 'skipped', reason: 'invalid_input' };
    }

    const rawNodeId = input.agentNodeId?.trim() || LOCAL_NODE_ID;
    const normalizedNodeId = rawNodeId === 'hub' ? LOCAL_NODE_ID : rawNodeId;
    const onboardingAgentRecord = normalizedNodeId === LOCAL_NODE_ID ? safeGetAgent(cleanAgentId) : null;

    // Never self-wake THIS node's own local coordinator (`_friday` / `总控`) on onboarding.
    // Remote peer coordinators (e.g. Windows Friday joined to a Mac project) are NOT skipped here
    // and take the `remote_notified` path below.
    if (
      cleanProjectId === OWNER_TASK_ID
      || (normalizedNodeId === LOCAL_NODE_ID
        && isCoordinatorAgentId(cleanAgentId, {
          role: onboardingAgentRecord?.role,
          nodeId: normalizedNodeId,
        }))
    ) {
      return { status: 'skipped', reason: 'owner_self' };
    }

    const task = await tasksService.readTask(cleanProjectId).catch(() => null);
    if (task && (task.parentId || task.status === 'archived')) {
      return { status: 'skipped', reason: 'subtask_or_archived' };
    }

    const dedupeKey = `${cleanProjectId}::${normalizedNodeId}::${cleanAgentId}`;
    const currentTime = now();
    const lastTriggeredAt = recentOnboardingDispatches.get(dedupeKey);
    if (lastTriggeredAt !== undefined && currentTime - lastTriggeredAt < onboardingDedupeWindowMs) {
      return { status: 'skipped', reason: 'deduplicated' };
    }
    recentOnboardingDispatches.set(dedupeKey, currentTime);
    if (recentOnboardingDispatches.size > 500) {
      for (const [key, ts] of recentOnboardingDispatches.entries()) {
        if (currentTime - ts >= onboardingDedupeWindowMs) {
          recentOnboardingDispatches.delete(key);
        }
      }
    }

    const normalizedInput: ProjectOnboardingWakeupInput = {
      ...input,
      projectId: cleanProjectId,
      projectTitle: input.projectTitle?.trim() || task?.title || cleanProjectId,
      projectDir: input.projectDir?.trim() || task?.taskDir || null,
      repos: input.repos && input.repos.length > 0 ? input.repos : (task?.repos ?? []),
      projectChannelId: cleanChannelId,
      agentId: cleanAgentId,
      agentNodeId: normalizedNodeId,
    };

    // Remote agent (e.g. Windows node): never launch a local PTY; notify via targeted project-group mention for `/ws/group-sync`.
    if (normalizedNodeId !== LOCAL_NODE_ID) {
      await groupChatService.refreshRemoteAgentAvatars?.({ timeoutMs: 800 }).catch(() => undefined);
      const channel =
        groupChatService.getChannelWithLiveParticipants?.(cleanChannelId)
        ?? groupChatService.repository.getChannelById(cleanChannelId);
      const remoteParticipant = channel?.participants.find(
        (p) => p.nodeId === normalizedNodeId && p.agentId?.trim() === cleanAgentId,
      );
      const mentionTargets = [buildAgentParticipantKey(normalizedNodeId, cleanAgentId)];
      if (remoteParticipant?.sessionId?.trim() && remoteParticipant.taskId?.trim()) {
        mentionTargets.push(
          buildSessionParticipantKey(
            normalizedNodeId,
            remoteParticipant.taskId.trim(),
            remoteParticipant.sessionId.trim(),
          ),
        );
      }
      const displayLabel = remoteParticipant?.label?.trim() || cleanAgentId;
      await groupChatService.sendMessage({
        channelId: cleanChannelId,
        senderType: 'owner',
        senderName: OWNER_DISPLAY_NAME,
        taskId: OWNER_TASK_ID,
        taskTitle: OWNER_DISPLAY_NAME,
        mentions: mentionTargets,
        needsUserAttention: false,
        content: `@${displayLabel} 欢迎加入项目「${normalizedInput.projectTitle}」，请先查阅项目文档并在本群简短报到（1-2 句即可）。`,
      });
      return {
        status: 'remote_notified',
        agentId: cleanAgentId,
        agentNodeId: normalizedNodeId,
        projectId: cleanProjectId,
      };
    }

    return dispatchLocalProjectOnboarding(normalizedInput);
  };

  const flushPendingOnboardingsForSession = async (sessionId?: string | null): Promise<void> => {
    if (pendingOnboardings.size === 0) return;
    const cleanSessionLower = sessionId?.trim().toLowerCase() || '';
    for (const [key, queuedInput] of [...pendingOnboardings.entries()]) {
      if (cleanSessionLower) {
        const parsed = parseWakeTargetKey(key);
        const agentSessionLower = safeGetAgent(queuedInput.agentId)?.sessionId?.trim().toLowerCase() || '';
        const matchesSession =
          parsed.sessionId?.toLowerCase() === cleanSessionLower
          || agentSessionLower === cleanSessionLower;
        if (!matchesSession) continue;
      }
      await dispatchLocalProjectOnboarding(queuedInput);
    }
  };

  const flushMatchingWakeupsForPty = async (taskId: string | null, sessionId: string | null): Promise<void> => {
    if (sessionId) {
      await flushPendingOnboardingsForSession(sessionId);
    }
    if (!taskId) return;
    if (sessionId) {
      const sessionKey = buildWakeTargetKey(taskId, sessionId);
      if (pendingWakeups.has(sessionKey)) {
        await flushTaskWakeup(taskId, undefined, sessionId);
      }
    }
    if (pendingWakeups.has(taskId)) {
      await flushTaskWakeup(taskId);
    }
  };

  const handleLifecycleEvent = async (event: ManagedPtyLifecycleEvent): Promise<void> => {
    deliveryConfirmation.notifyLifecycleEvent(event);
    const previous = trackedPtys.get(event.ptyKey);
    const turnStartedAt = previous?.turnStartedAt ?? event.lastDispatchedAt;

    if (event.type === 'exit') {
      trackedPtys.delete(event.ptyKey);
      clearStaleAgentSessionIfInvalidOnExit(event);
      ptyKeyToAgentId.delete(event.ptyKey);
      if (event.taskId && event.taskId !== OWNER_TASK_ID) {
        await emitCrashAlertForPty({
          ptyKey: event.ptyKey,
          taskId: event.taskId,
          provider: event.provider,
          sessionId: event.sessionId,
          recentOutput: event.recentOutput,
          turnStartedAt,
          eventType: 'exit',
          exitCode: event.exitCode,
          signal: event.signal,
        });
      }
      await flushMatchingWakeupsForPty(event.taskId, event.sessionId);
      return;
    }

    if (event.type === 'turn_idle') {
      trackedPtys.set(event.ptyKey, {
        state: 'idle',
        busy: false,
        turnStartedAt: null,
        lastDispatchedAt: event.lastDispatchedAt,
        taskId: event.taskId,
        provider: event.provider,
        sessionId: event.sessionId,
      });

      await flushMatchingWakeupsForPty(event.taskId, event.sessionId);
    }
  };

  const pollManagedPtysOnce = async (): Promise<void> => {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      const snapshots = listAllPtySnapshots();
      const activeKeys = new Set<string>();
      const newlyIdleWakeKeys = new Set<string>();

      for (const snapshot of snapshots) {
        if (!snapshot.ptyKey) continue;
        activeKeys.add(snapshot.ptyKey);
        const prev = trackedPtys.get(snapshot.ptyKey);
        const dispatchedAtMs = snapshot.lastDispatchedAt ? Date.parse(snapshot.lastDispatchedAt) : null;
        const validDispatchedAt = dispatchedAtMs !== null && Number.isFinite(dispatchedAtMs)
          ? dispatchedAtMs
          : null;

        const wasRunning = prev ? (prev.busy || prev.state === 'running') : false;
        const isRunning = snapshot.busy || snapshot.state === 'running';

        if (isRunning) {
          trackedPtys.set(snapshot.ptyKey, {
            state: snapshot.state,
            busy: true,
            turnStartedAt: prev?.turnStartedAt ?? validDispatchedAt ?? now(),
            lastDispatchedAt: validDispatchedAt,
            taskId: snapshot.taskId,
            provider: snapshot.provider,
            sessionId: snapshot.sessionId,
          });
          continue;
        }

        trackedPtys.set(snapshot.ptyKey, {
          state: snapshot.state,
          busy: false,
          turnStartedAt: null,
          lastDispatchedAt: validDispatchedAt,
          taskId: snapshot.taskId,
          provider: snapshot.provider,
          sessionId: snapshot.sessionId,
        });

        if (wasRunning && snapshot.state === 'idle' && snapshot.taskId) {
          if (snapshot.sessionId) {
            const sessionKey = buildWakeTargetKey(snapshot.taskId, snapshot.sessionId);
            if (pendingWakeups.has(sessionKey)) newlyIdleWakeKeys.add(sessionKey);
          }
          if (pendingWakeups.has(snapshot.taskId)) {
            newlyIdleWakeKeys.add(snapshot.taskId);
          }
        }
      }

      for (const trackedKey of [...trackedPtys.keys()]) {
        if (!activeKeys.has(trackedKey)) {
          trackedPtys.delete(trackedKey);
        }
      }

      for (const wakeKey of newlyIdleWakeKeys) {
        const target = parseWakeTargetKey(wakeKey);
        await flushTaskWakeup(target.taskId, undefined, target.sessionId, target.agentId);
      }

      for (const wakeKey of [...pendingWakeups.keys()]) {
        if (!newlyIdleWakeKeys.has(wakeKey)) {
          const target = parseWakeTargetKey(wakeKey);
          await flushTaskWakeup(target.taskId, undefined, target.sessionId, target.agentId);
        }
      }

      if (pendingOnboardings.size > 0) {
        await flushPendingOnboardingsForSession(null);
      }
    } finally {
      pollInFlight = false;
    }
  };

  const isTaskWakeupPending = (taskId: string, sessionId?: string): boolean => {
    if (sessionId) {
      return (pendingWakeups.get(buildWakeTargetKey(taskId, sessionId))?.size ?? 0) > 0;
    }
    if ((pendingWakeups.get(taskId)?.size ?? 0) > 0) return true;
    const prefix = `${taskId}${WAKE_TARGET_SEP}`;
    for (const [key, channels] of pendingWakeups.entries()) {
      if (key.startsWith(prefix) && channels.size > 0) return true;
    }
    return false;
  };

  const isPtyProtectedByPendingWakeup: HotPtyProtectionCheck = (session) => {
    const taskId = session.taskId?.trim();
    const sessionId = session.sessionId?.trim();
    if (taskId) {
      if (sessionId && isTaskWakeupPending(taskId, sessionId)) return true;
      if ((pendingWakeups.get(taskId)?.size ?? 0) > 0) return true;
      if (!sessionId && isTaskWakeupPending(taskId)) return true;
    }
    if (sessionId) {
      const suffix = `${WAKE_TARGET_SEP}${sessionId}`;
      for (const [key, channels] of pendingWakeups.entries()) {
        if (channels.size > 0 && key.endsWith(suffix)) return true;
      }
    }
    return false;
  };

  const start = (): void => {
    isStopped = false;
    if (!unsubscribeMessageCreated) {
      unsubscribeMessageCreated = groupChatService.onMessageCreated((message, meta) => {
        deliveryConfirmation.notifyMessageCreated(message);
        if (meta.isReplay === true) {
          recordReplayedMessageId(message.id);
          return;
        }
        const channelId = message.channelId || MAIN_GROUP_CHANNEL_ID;

        // 1. Main group (peer-equal anti-collision routing):
        //    - Unmentioned messages wake NOBODY (prevents multi-machine Friday collisions).
        //    - Local `system_fallback` alerts wake ONLY THIS machine's coordinator.
        //    - Human operator (`senderType === 'user'`) wakes ONLY members/coordinators explicitly listed
        //      in `message.mentions` via structured IDs matching THIS node's ownership.
        //    - Non-user messages wake ONLY THIS machine's coordinator when explicitly listed in `message.mentions`
        //      via structured IDs (never waking ordinary worker agents).
        if (channelId === MAIN_GROUP_CHANNEL_ID) {
          const scheduleMainGroupTargets = (targets: DmWakeTarget[]) => {
            for (const target of targets) {
              const wakeKey = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
              let idSet = pendingMainGroupMentionIds.get(wakeKey);
              if (!idSet) {
                idSet = new Set<number>();
                pendingMainGroupMentionIds.set(wakeKey, idSet);
              }
              idSet.add(message.id);
              scheduleTargetWakeup(target, MAIN_GROUP_CHANNEL_ID);
            }
          };

          if (message.kind === 'system_fallback') {
            if (meta.origin === 'local') {
              const explicitOwners = resolveMainGroupOwnerMentionTargets({
                message,
                origin: meta.origin,
                assignedNodeIdOnHub: groupChatService.getAssignedNodeIdOnHub(),
                mentionsNormalizedToLocal: meta.mentionsNormalizedToLocal,
                listLocalAgents: safeListLocalAgents,
              });
              if (explicitOwners.length > 0) {
                scheduleMainGroupTargets(explicitOwners);
              } else {
                const localCoords = safeListLocalAgents().filter((a) =>
                  isCoordinatorAgentId(a.id, { role: a.role, nodeId: LOCAL_NODE_ID }),
                );
                const preferredCoord =
                  localCoords.find((a) => a.id === OWNER_TASK_ID || a.id.endsWith('-high'))
                  ?? localCoords[0];
                if (preferredCoord) {
                  const sid = preferredCoord.sessionId?.trim() || undefined;
                  scheduleMainGroupTargets([
                    {
                      taskId: OWNER_TASK_ID,
                      ...(sid ? { sessionId: sid } : {}),
                      agentId: preferredCoord.id,
                    },
                  ]);
                } else {
                  scheduleTargetWakeup({ taskId: OWNER_TASK_ID }, MAIN_GROUP_CHANNEL_ID);
                }
              }
            }
            return;
          }

          if (message.senderType === 'user') {
            void resolveMainGroupUserMentionTargets({
              message,
              origin: meta.origin,
              assignedNodeIdOnHub: groupChatService.getAssignedNodeIdOnHub(),
              mentionsNormalizedToLocal: meta.mentionsNormalizedToLocal,
              listLocalMembers: (opts) => groupChatService.listLocalMembers(opts),
              listLocalAgents: safeListLocalAgents,
            })
              .then((targets) => {
                scheduleMainGroupTargets(targets);
              })
              .catch((error: unknown) => {
                console.warn('[WARN] GroupChat failed to resolve main-group user @mention targets:', error);
              });
            return;
          }

          const ownerTargets = resolveMainGroupOwnerMentionTargets({
            message,
            origin: meta.origin,
            assignedNodeIdOnHub: groupChatService.getAssignedNodeIdOnHub(),
            mentionsNormalizedToLocal: meta.mentionsNormalizedToLocal,
            listLocalAgents: safeListLocalAgents,
          });
          if (ownerTargets.length > 0) {
            scheduleMainGroupTargets(ownerTargets);
          }
          return;
        }

        // 2. Project-scoped group chat (`project:<nodeId>:<taskId>`):
        //    routes boss @mentions (or default PM when unmentioned) and member pings with anti-self & anti-loop guards.
        if (isProjectGroupChannelId(channelId)) {
          // Always prefer live participants synthesized from `workbench_project_members` + `workbench_agents`
          // so kicked/unbound/renamed members never rely on stale static `participants_json` snapshots.
          const channel =
            groupChatService.getChannelWithLiveParticipants?.(channelId)
            ?? groupChatService.repository.getChannelById(channelId)
            ?? meta.channel;
          if (!channel) return;

          if (message.senderType === 'user' || message.senderType === 'owner') {
            dmHopStates.delete(channel.id);
          }

          const targets = resolveProjectGroupWakeTargets({
            message,
            channel,
            origin: meta.origin,
            assignedNodeIdOnHub: groupChatService.getAssignedNodeIdOnHub(),
            selfNodeAliases: groupChatService.getSelfNodeAliases?.(),
            targetNodeId: meta.targetNodeId,
            mentionsNormalizedToLocal: meta.mentionsNormalizedToLocal,
            resolveAgentSessionId: (agentId) => safeGetAgent(agentId)?.sessionId ?? null,
          });
          if (targets.length === 0) {
            return;
          }

          if (message.senderType === 'member') {
            const currentTime = now();
            let state = dmHopStates.get(channel.id);
            if (!state || currentTime - state.windowStartAt > agentDmHopWindowMs) {
              pruneDmHopStates(currentTime);
              state = { hops: 0, windowStartAt: currentTime, paused: false };
              dmHopStates.set(channel.id, state);
            }
            state.hops += 1;
            if (state.hops > maxAgentDmHops) {
              if (!state.paused) {
                state.paused = true;
                void groupChatService
                  .postSystemFallback({
                    channelId: MAIN_GROUP_CHANNEL_ID,
                    content: `@${OWNER_DISPLAY_NAME} 项目群「${channel.title}」（${channel.id}）在短时间内连续自动互相唤醒已达上限（${maxAgentDmHops} 轮），已自动暂停自动唤醒以防止死循环，请查看并决定是否介入。`,
                    mentions: [resolveLocalCoordinatorMentionId()],
                    needsUserAttention: false,
                  })
                  .catch((error: unknown) => {
                    console.warn('[WARN] GroupChat failed to post project-group loop alert:', error);
                  });
              }
              return;
            }
          }

          for (const target of targets) {
            const wakeKey = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
            const triggerKey = buildProjectTriggerKey(wakeKey, channel.id);
            let idSet = pendingProjectGroupTriggerIds.get(triggerKey);
            if (!idSet) {
              idSet = new Set<number>();
              pendingProjectGroupTriggerIds.set(triggerKey, idSet);
            }
            idSet.add(message.id);
            scheduleTargetWakeup(target, channel.id);
          }
          return;
        }

        // 3. Transparent DM channel: resolve target local task/session(s) with strict anti-self & anti-loop guards.
        const channel = meta.channel ?? groupChatService.repository.getChannelById(channelId);
        if (!channel || channel.kind !== 'dm') return;

        const targets = resolveDmWakeTargets({
          message,
          channel,
          origin: meta.origin,
          assignedNodeIdOnHub: groupChatService.getAssignedNodeIdOnHub(),
          targetNodeId: meta.targetNodeId,
          targetSessionId: meta.targetSessionId,
          mentionsNormalizedToLocal: meta.mentionsNormalizedToLocal,
          resolveAgentSessionId: (agentId) => {
            const found = safeGetAgent(agentId);
            return found ? (found.sessionId ?? null) : undefined;
          },
        });
        if (targets.length === 0) {
          if (message.senderType === 'user' || message.senderType === 'owner') {
            dmHopStates.delete(channel.id);
          }
          return;
        }

        const guard = checkAndUpdateAgentDmLoopGuard(message, channel);
        if (!guard.allowed) {
          return;
        }

        for (const target of targets) {
          scheduleTargetWakeup(target, channel.id);
        }
      });
    }
    if (!unsubscribeLifecycle) {
      unsubscribeLifecycle = subscribePtyLifecycle((event) => {
        void handleLifecycleEvent(event);
      });
    }
    if (!unregisterHotPtyProtection) {
      unregisterHotPtyProtection = registerHotPtyProtection(isPtyProtectedByPendingWakeup);
    }
    if (!pollTimer && pollIntervalMs > 0) {
      pollTimer = setInterval(() => {
        void pollManagedPtysOnce();
      }, pollIntervalMs);
      pollTimer.unref?.();
    }
  };

  const stop = (): void => {
    isStopped = true;
    for (const timer of wakeupDebounceTimers.values()) {
      clearTimeout(timer);
    }
    wakeupDebounceTimers.clear();
    wakeupFailureBackoff.clear();
    deliveryConfirmation.clearAll();
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    unregisterHotPtyProtection?.();
    unregisterHotPtyProtection = null;
    unsubscribeLifecycle?.();
    unsubscribeLifecycle = null;
    unsubscribeMessageCreated?.();
    unsubscribeMessageCreated = null;
  };

  return {
    start,
    stop,
    flushOwnerWakeup,
    flushTaskWakeup,
    wakeAgentForProjectOnboarding,
    pollManagedPtysOnce,
    handleLifecycleEvent,
    isOwnerWakeupPending: () => isTaskWakeupPending(OWNER_TASK_ID),
    isTaskWakeupPending,
  };
}

export type GroupChatCoordinator = ReturnType<typeof createGroupChatCoordinator>;

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';

import type { GroupPendingQueueItem } from '@shared/group-chat-wave3-contract.js';
import { parseCanonicalAgentKey } from '@shared/sync-contract.js';
import {
  sessionsDb,
  workbenchAgentsDb,
  type WorkbenchAgentsRepository,
} from '@/modules/database/index.js';
import { SUPPORTED_AGENT_PROVIDERS } from '@/modules/providers/index.js';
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
  formatSanitizedWakeupFailureBody,
  type PendingDeliveryConfirmation,
  type WakeupFailureCause,
} from '@/modules/group-chat/delivery-confirmation.js';
import type { GroupChatService } from '@/modules/group-chat/group-chat.service.js';
import {
  buildDmWakeupPrompt,
  buildMainGroupUserMentionPrompt,
  buildOwnerWakeupPrompt,
  buildProjectGroupWakeupPrompt,
  buildProjectOffboardingPrompt,
  buildProjectOnboardingPrompt,
  formatWakeupMessageTime,
  MAX_WAKEUP_BATCH_BODY_CHARS,
  MAX_WAKEUP_MESSAGE_BODY_CHARS,
  parseWakeupMessageTimestampMs,
  summarizeRecentOutput,
  type ProjectOffboardingWakeupInput,
  type ProjectOffboardingWakeupResult,
  type ProjectOnboardingWakeupInput,
  type ProjectOnboardingWakeupResult,
} from '@/modules/group-chat/wakeup-prompts.js';
import {
  buildWakeTargetKey,
  getReaderIdForTarget,
  isAgentToAgentDm,
  isOwnerParticipant,
  isSameParticipantNode,
  isStatusDeliveryMessage,
  isTargetStillInProjectChannel,
  parseWakeTargetKey,
  resolveDmWakeTargets,
  resolveMainGroupDefaultWakeTargets,
  resolveMainGroupOwnerMentionTargets,
  resolveMainGroupUserMentionTargets,
  resolveProjectGroupWakeTargets,
  shouldWakeGroupOwner,
  WAKE_TARGET_SEP,
  type DmWakeTarget,
} from '@/modules/group-chat/wakeup-routing.js';
import type { SyncService } from '@/modules/sync/index.js';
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
  GroupChannelParticipant,
  GroupChannelRecord,
  GroupMessageRecord,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export {
  buildDmWakeupPrompt,
  buildMainGroupUserMentionPrompt,
  buildOwnerWakeupPrompt,
  buildProjectGroupWakeupPrompt,
  buildProjectOffboardingPrompt,
  buildProjectOnboardingPrompt,
  DEFAULT_MAX_AGENT_DM_HOPS,
  formatWakeupMessageTime,
  isAgentToAgentDm,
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
  ProjectOffboardingWakeupInput,
  ProjectOffboardingWakeupResult,
  ProjectOnboardingWakeupInput,
  ProjectOnboardingWakeupResult,
};

const VALID_DISPATCH_PROVIDERS = new Set<DispatchProvider>(SUPPORTED_AGENT_PROVIDERS);
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_WAKEUP_DEBOUNCE_MS = 150;
const DEFAULT_MAX_AGENT_DM_HOPS = 30;
const DEFAULT_AGENT_DM_HOP_WINDOW_MS = 10 * 60 * 1_000;

type ChannelWithAutoWakePause = GroupChannelRecord & {
  autoWakePausedAt?: string | null;
  autoWakePauseReason?: string | null;
};

type GroupChatRepositoryWithAutoWakePause = GroupChatService['repository'] & {
  setChannelAutoWakePause?: (
    channelId: string,
    pausedAt: string | null,
    reason: string | null,
  ) => ChannelWithAutoWakePause | null;
};
const MAX_DM_HOP_STATES = 500;
const WAKEUP_FAILURE_BACKOFF_INITIAL_MS = 1_000;
const WAKEUP_FAILURE_BACKOFF_MAX_MS = 60_000;
const DEFAULT_ONBOARDING_DEDUPE_WINDOW_MS = 10_000;
const DEFAULT_BLOB_WAIT_MAX_MS = 6_000;
const DEFAULT_BLOB_WAIT_POLL_MS = 100;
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
        if (msg.msgUid === latest.msgUid) return true;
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
  syncService?: Pick<SyncService, 'emitLocalOp' | 'onOpsApplied' | 'repository'>;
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
  /** Optional cross-node targeted onboarding dispatcher (typically wired to `syncManager.dispatchRemoteProjectOnboarding`). */
  dispatchRemoteProjectOnboarding?: (targetPeerId: string, input: ProjectOnboardingWakeupInput) => boolean;
  /** Optional cross-node silent offboarding dispatcher (typically wired to `syncManager.dispatchRemoteProjectOffboarding`). */
  dispatchRemoteProjectOffboarding?: (targetPeerId: string, input: ProjectOffboardingWakeupInput) => boolean;
  /** Bounded max wait before building wakeup prompt when remote image blobs are still syncing. */
  blobWaitMaxMs?: number;
  /** Short poll interval while waiting for pending image blobs to become ready. */
  blobWaitPollIntervalMs?: number;
  now?: () => number;
};

export type OwnerWakeupResult =
  | { status: 'no_unread' }
  | { status: 'queued_busy'; pendingCount: number }
  | { status: 'skipped_no_target'; pendingCount: number }
  | {
    status: 'dispatched';
    deliveredCount: number;
    maxSortKey: string;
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

type InternalPendingQueueEntry = {
  queueId: string;
  channelId: string;
  wakeKey: string;
  target: DmWakeTarget;
  msgUid: string;
  sortKey: string;
  agentId: string | null;
  agentName: string | null;
  nodeId: string;
  content: string;
  edited: boolean;
  steered: boolean;
  priority: number;
  enqueuedAt: string;
  seq: number;
};

const MAX_PENDING_QUEUE_PREVIEW_CHARS = 120;
const MAX_CANCELLED_QUEUE_UIDS_PER_SCOPE = 500;

function buildPendingQueuePreview(content: string): string {
  const collapsed = content.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_PENDING_QUEUE_PREVIEW_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_PENDING_QUEUE_PREVIEW_CHARS - 1).trimEnd()}…`;
}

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

function resolveAgentLaunchCwd(agent: Pick<CoordinatorAgentRecord, 'workspaceDir'>): string {
  const dir = agent.workspaceDir?.trim();
  if (!dir || !path.isAbsolute(dir)) throw new Error('人员工作目录无效');
  return path.resolve(dir);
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
    syncService,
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
    blobWaitMaxMs = DEFAULT_BLOB_WAIT_MAX_MS,
    blobWaitPollIntervalMs = DEFAULT_BLOB_WAIT_POLL_MS,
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

  const safeListAllLocalAgents = (): CoordinatorAgentRecord[] => {
    try {
      return agentsRepository.listAgents?.({ includeArchived: true }) ?? [];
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

  const getSelfPeerId = (): string => groupChatService.getNodeId();

  type ActiveProjectMemberLike = {
    agentId: string;
    agentNodeId?: string | null;
    memberRole?: string | null;
    agent?: {
      sessionId?: string | null;
      isCoordinator?: boolean | null;
    } | null;
  };

  const resolveProjectOwnerNodeName = (
    ownerNodeId: string | null | undefined,
    channel: GroupChannelRecord | null,
    messages: ReadonlyArray<GroupMessageRecord>,
  ): string | null => {
    const cleanOwnerId = ownerNodeId?.trim() || '';
    if (!cleanOwnerId) return null;
    const serviceWithNodeName = groupChatService as GroupChatService & {
      resolveNodeName?: (peerId: string) => string;
    };
    if (typeof serviceWithNodeName.resolveNodeName === 'function') {
      const fromService = serviceWithNodeName.resolveNodeName(cleanOwnerId)?.trim() || '';
      if (fromService && fromService !== cleanOwnerId) return fromService;
    }
    const fromReplicated = syncService?.repository.getReplicatedNode?.(cleanOwnerId)?.displayName?.trim() || '';
    if (fromReplicated) return fromReplicated;
    const fromParticipant = channel?.participants.find(
      (p) => p.nodeId === cleanOwnerId && p.nodeName?.trim(),
    )?.nodeName?.trim() || '';
    if (fromParticipant) return fromParticipant;
    const fromMessage = messages.find(
      (m) => m.nodeId === cleanOwnerId && m.nodeName?.trim(),
    )?.nodeName?.trim() || '';
    if (fromMessage) return fromMessage;
    return cleanOwnerId;
  };

  const findMatchingActiveTaskMember = (
    members: ReadonlyArray<ActiveProjectMemberLike> | null | undefined,
    criteria: {
      selfPeerId: string;
      recipientAgentId?: string;
      pinnedSessionId?: string;
      taskId: string;
    },
  ): ActiveProjectMemberLike | null => {
    if (!members || members.length === 0) return null;
    const localMembers = members.filter((member) => {
      const nodeId = member.agentNodeId?.trim();
      return !nodeId || nodeId === criteria.selfPeerId;
    });
    if (localMembers.length === 0) return null;
    if (criteria.recipientAgentId) {
      const byAgent = localMembers.find((member) => member.agentId === criteria.recipientAgentId);
      if (byAgent) return byAgent;
    }
    if (criteria.pinnedSessionId) {
      const pinnedLower = criteria.pinnedSessionId.toLowerCase();
      const bySession = localMembers.find(
        (member) => member.agent?.sessionId?.trim().toLowerCase() === pinnedLower,
      );
      if (bySession) return bySession;
    }
    if (criteria.taskId === OWNER_TASK_ID) {
      const byCoord = localMembers.find((member) =>
        isCoordinatorAgentId(member.agentId, { isCoordinator: member.agent?.isCoordinator }),
      );
      if (byCoord) return byCoord;
    }
    return localMembers.find((member) => member.agentId === criteria.taskId) ?? null;
  };

  const findMatchingLocalChannelParticipant = (
    participants: ReadonlyArray<GroupChannelParticipant> | null | undefined,
    criteria: {
      selfPeerId: string;
      recipientAgentId?: string;
      pinnedSessionId?: string;
      taskId: string;
    },
  ): GroupChannelParticipant | null => {
    if (!participants || participants.length === 0) return null;
    const localParticipants = participants.filter(
      (p) => p.kind !== 'user' && p.nodeId === criteria.selfPeerId,
    );
    if (localParticipants.length === 0) return null;
    if (criteria.recipientAgentId) {
      const byAgent = localParticipants.find((p) => {
        const pAgentId = p.agentId?.trim() || parseCanonicalAgentKey(p.key)?.agentId || '';
        return pAgentId === criteria.recipientAgentId;
      });
      if (byAgent) return byAgent;
    }
    if (criteria.pinnedSessionId) {
      const pinnedLower = criteria.pinnedSessionId.toLowerCase();
      const bySession = localParticipants.find(
        (p) => p.sessionId?.trim().toLowerCase() === pinnedLower,
      );
      if (bySession) return bySession;
    }
    if (criteria.taskId === OWNER_TASK_ID) {
      const byOwner = localParticipants.find((p) => isOwnerParticipant(p));
      if (byOwner) return byOwner;
    }
    return localParticipants.find((p) => p.taskId === criteria.taskId) ?? null;
  };

  const resolveRecipientProjectMemberRole = (options: {
    activeMembers?: ReadonlyArray<ActiveProjectMemberLike> | null;
    channel?: GroupChannelRecord | null;
    selfPeerId: string;
    recipientAgentId?: string;
    pinnedSessionId?: string;
    taskId: string;
  }): string => {
    const fromMembers = findMatchingActiveTaskMember(options.activeMembers, options);
    if (fromMembers?.memberRole?.trim()) {
      return fromMembers.memberRole.trim();
    }
    const fromChannel = findMatchingLocalChannelParticipant(options.channel?.participants, options);
    if (fromChannel?.memberRole?.trim()) {
      return fromChannel.memberRole.trim();
    }
    return 'member';
  };

  const resolveLocalCoordinatorMentionId = (): string => {
    const selfPeerId = getSelfPeerId();
    const localCoords = safeListLocalAgents().filter((a) =>
      isCoordinatorAgentId(a.id, { isCoordinator: a.isCoordinator }),
    );
    const preferred = localCoords.find((a) => a.id === OWNER_TASK_ID || a.id.endsWith('-high')) ?? localCoords[0];
    if (preferred?.id) {
      return buildAgentParticipantKey(selfPeerId, preferred.id);
    }
    return buildTaskParticipantKey(selfPeerId, OWNER_TASK_ID);
  };

  const trackedPtys = new Map<string, TrackedPtyState>();
  const ptyKeyToAgentId = new Map<string, string>();
  const clearedInvalidSessionIds = new Set<string>();
  const announcedCrashExits = new Set<string>();
  const replayedMessageUids = new Set<string>();
  const recordReplayedMessageUid = (msgUid: string): void => {
    if (!msgUid) return;
    replayedMessageUids.add(msgUid);
    if (replayedMessageUids.size > MAX_REPLAYED_MESSAGE_IDS) {
      const oldest = replayedMessageUids.values().next().value;
      if (oldest !== undefined) {
        replayedMessageUids.delete(oldest);
      }
    }
  };
  /**
   * Filters out historical replayed messages from unread slices so a subsequent real-time `@`
   * wakeup never spills days-old synced history into the agent's prompt.
   */
  const filterOutHistoricalReplays = (
    messages: GroupMessageRecord[],
    cursor?: { lastReadSortKey: string; updatedAt?: string } | null,
  ): GroupMessageRecord[] => {
    const cursorBaselineMs = (() => {
      if (!cursor || !cursor.lastReadSortKey) return null;
      return cursor.updatedAt ? parseWakeupMessageTimestampMs(cursor.updatedAt) : null;
    })();
    return messages.filter((msg) => {
      if (replayedMessageUids.has(msg.msgUid)) {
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
  // For non-owner members explicitly `@`mentioned by the boss in `'group'`, tracks exact msgUids
  // so workers receive ONLY the boss's `@` pings (not historical main-group chatter).
  const pendingMainGroupMentionUids = new Map<string, Set<string>>();
  // For project-scoped group chats (`project:*`), tracks exact triggering msgUids per `(wakeKey, channelId)`
  // so members receive ONLY the messages that actually triggered their wakeup rather than dumping unrelated history.
  const pendingProjectGroupTriggerUids = new Map<string, Set<string>>();
  const buildProjectTriggerKey = (wakeKey: string, channelId: string): string =>
    `${wakeKey}${WAKE_TARGET_SEP}${channelId}`;
  const buildQueueScopeKey = (wakeKey: string, channelId: string): string =>
    `${wakeKey}\0${channelId}`;
  const buildQueueEntryDedupKey = (wakeKey: string, channelId: string, msgUid: string): string =>
    `${wakeKey}\0${channelId}\0${msgUid}`;
  const pendingQueueById = new Map<string, InternalPendingQueueEntry>();
  const pendingQueueKeyToId = new Map<string, string>();
  const cancelledQueueMsgUids = new Map<string, Set<string>>();
  let pendingQueueSeq = 0;
  let steerPriorityCursor = 0;
  const flushInFlightKeys = new Set<string>();
  const wakeupFailureBackoff = new Map<string, { attempts: number; retryAfterMs: number }>();
  const wakeupDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const dmHopStates = new Map<string, DmHopWindowState>();
  const pausedChannelIds = new Set<string>();
  const recentOnboardingDispatches = new Map<string, number>();
  // Queued onboarding wakeups deferred while a local agent's bound PTY is mid-turn.
  const pendingOnboardings = new Map<string, ProjectOnboardingWakeupInput>();
  const onboardingInFlightKeys = new Set<string>();
  const recentOffboardingDispatches = new Map<string, number>();
  const seenOffboardingEventIds = new Set<string>();
  // Queued silent offboarding wakeups deferred while a local agent's existing PTY is mid-turn.
  const pendingOffboardings = new Map<string, ProjectOffboardingWakeupInput>();
  const offboardingInFlightKeys = new Set<string>();
  let remoteOnboardingDispatcher: ((targetPeerId: string, input: ProjectOnboardingWakeupInput) => boolean) | null =
    dependencies.dispatchRemoteProjectOnboarding ?? null;
  let remoteOffboardingDispatcher: ((targetPeerId: string, input: ProjectOffboardingWakeupInput) => boolean) | null =
    dependencies.dispatchRemoteProjectOffboarding ?? null;
  let isStopped = false;
  let pollInFlight = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribeLifecycle: (() => void) | null = null;
  let unsubscribeMessageCreated: (() => void) | null = null;
  let unsubscribeSyncOpsApplied: (() => void) | null = null;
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

  const resolveQueueAgentDisplay = (target: DmWakeTarget): { agentId: string | null; agentName: string | null } => {
    const candidateId = target.agentId?.trim() || (target.taskId !== OWNER_TASK_ID ? target.taskId.trim() : '');
    const agentRecord = candidateId ? safeGetAgent(candidateId) : null;
    if (agentRecord) {
      return {
        agentId: agentRecord.id,
        agentName: agentRecord.name?.trim() || agentRecord.id,
      };
    }
    if (target.taskId === OWNER_TASK_ID) {
      return {
        agentId: target.agentId?.trim() || OWNER_TASK_ID,
        agentName: OWNER_DISPLAY_NAME,
      };
    }
    return {
      agentId: candidateId || null,
      agentName: candidateId || null,
    };
  };

  const recordCancelledQueueMsgUid = (wakeKey: string, channelId: string, msgUid: string): void => {
    const scopeKey = buildQueueScopeKey(wakeKey, channelId);
    let set = cancelledQueueMsgUids.get(scopeKey);
    if (!set) {
      set = new Set<string>();
      cancelledQueueMsgUids.set(scopeKey, set);
    }
    set.add(msgUid);
    while (set.size > MAX_CANCELLED_QUEUE_UIDS_PER_SCOPE) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  };

  const resolveWakeTargetSessionState = (
    taskId: string,
    pinnedSessionId?: string,
    agentId?: string,
  ): {
    cleanAgentId: string | undefined;
    effectiveRawPinnedSession: string | undefined;
    agentRecord: CoordinatorAgentRecord | null;
    cleanPinnedSession: string | undefined;
    wakeKey: string;
  } => {
    const rawPinnedSession = pinnedSessionId?.trim() || undefined;
    const cleanAgentId = agentId?.trim() || undefined;
    const effectiveRawPinnedSession =
      rawPinnedSession && !clearedInvalidSessionIds.has(rawPinnedSession.toLowerCase())
        ? rawPinnedSession
        : undefined;
    let agentRecord: CoordinatorAgentRecord | null = null;
    if (cleanAgentId) {
      agentRecord = safeGetAgent(cleanAgentId);
    } else {
      const allLocalAgents = safeListAllLocalAgents();
      if (effectiveRawPinnedSession) {
        const pinnedLower = effectiveRawPinnedSession.toLowerCase();
        agentRecord = allLocalAgents.find(
          (agent) => agent.sessionId?.trim().toLowerCase() === pinnedLower,
        ) ?? null;
      } else if (taskId === OWNER_TASK_ID) {
        const localCoords = allLocalAgents.filter(
          (agent) => agent.status !== 'archived' && isCoordinatorAgentId(agent.id, { isCoordinator: agent.isCoordinator }),
        );
        agentRecord = localCoords.find((a) => a.id === OWNER_TASK_ID || a.id.endsWith('-high'))
          ?? localCoords[0]
          ?? null;
      } else if (taskId) {
        agentRecord = allLocalAgents.find((agent) => agent.id === taskId) ?? null;
      }
    }
    const rawAuthoritativeSession = agentRecord?.sessionId?.trim() || undefined;
    const authoritativeAgentSession =
      rawAuthoritativeSession && !clearedInvalidSessionIds.has(rawAuthoritativeSession.toLowerCase())
        ? rawAuthoritativeSession
        : undefined;
    // B28: For any known persistent agent in `workbench_agents`, ALWAYS prefer its current
    // authoritative `sessionId` over any stale `pinnedSessionId` carried on channel participants.
    const cleanPinnedSession = agentRecord
      ? authoritativeAgentSession
      : effectiveRawPinnedSession;
    const wakeKey = buildWakeTargetKey(taskId, effectiveRawPinnedSession, cleanAgentId);
    return {
      cleanAgentId,
      effectiveRawPinnedSession,
      agentRecord,
      cleanPinnedSession,
      wakeKey,
    };
  };

  const isTargetPtyCurrentlyBusy = (target: DmWakeTarget): boolean => {
    const { cleanAgentId, cleanPinnedSession: effectiveSession } = resolveWakeTargetSessionState(
      target.taskId,
      target.sessionId,
      target.agentId,
    );
    if (cleanAgentId && !effectiveSession) return false;
    const snapshots: ManagedPtyStatusSnapshot[] = [];
    const seen = new Set<string>();
    const addSnapshots = (list: readonly ManagedPtyStatusSnapshot[]) => {
      for (const snap of list) {
        if (effectiveSession && snap.sessionId?.toLowerCase() !== effectiveSession.toLowerCase()) continue;
        const key = snap.ptyKey || `${snap.taskId ?? ''}:${snap.provider}:${snap.sessionId ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        snapshots.push(snap);
      }
    };
    addSnapshots(listTaskPtySnapshots(target.taskId, []));
    if (effectiveSession && !snapshots.some((s) => s.alive)) {
      addSnapshots(listAllPtySnapshots());
    }
    return snapshots.some((snap) => snap.alive && (snap.busy || snap.state === 'running' || snap.userTypingActive));
  };

  const pruneStalePendingQueueForChannel = (channelId: string): boolean => {
    const selfPeerId = getSelfPeerId();
    const channel = groupChatService.repository.getChannelById(channelId);
    const isProjectCh = isProjectGroupChannelId(channelId);
    let mutated = false;
    for (const [queueId, entry] of [...pendingQueueById.entries()]) {
      if (entry.channelId !== channelId) continue;
      const msgExists = groupChatService.repository.getMessageByUid(entry.msgUid);
      const resolved = resolveWakeTargetSessionState(
        entry.target.taskId,
        entry.target.sessionId,
        entry.target.agentId,
      );
      const agentArchived = resolved.agentRecord?.status === 'archived';
      const leftProject = isProjectCh && (
        !channel
        || !isTargetStillInProjectChannel(
          channel,
          selfPeerId,
          entry.target.taskId,
          resolved.cleanPinnedSession,
          resolved.cleanAgentId,
        )
      );
      if (!msgExists || agentArchived || leftProject) {
        pendingQueueById.delete(queueId);
        pendingQueueKeyToId.delete(buildQueueEntryDedupKey(entry.wakeKey, entry.channelId, entry.msgUid));
        mutated = true;
      }
    }
    return mutated;
  };

  const listPendingQueue = (channelId: string): GroupPendingQueueItem[] => {
    const cleanChannelId = channelId.trim();
    if (!cleanChannelId) return [];
    pruneStalePendingQueueForChannel(cleanChannelId);
    const channel = groupChatService.repository.getChannelById(cleanChannelId) as ChannelWithAutoWakePause | null;
    const isChannelBlocked = Boolean(
      channel?.autoWakePausedAt
      || (channel && isProjectGroupChannelId(channel.id) && channel.projectStatus === 'archived'),
    );

    const matching: InternalPendingQueueEntry[] = [];
    for (const entry of pendingQueueById.values()) {
      if (entry.channelId === cleanChannelId) {
        matching.push(entry);
      }
    }
    matching.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.sortKey !== b.sortKey) return a.sortKey < b.sortKey ? -1 : 1;
      return a.seq - b.seq;
    });

    return matching.map((entry, idx) => ({
      queueId: entry.queueId,
      channelId: entry.channelId,
      targetKey: entry.wakeKey,
      agentId: entry.agentId,
      agentName: entry.agentName,
      nodeId: entry.nodeId,
      content: entry.content,
      preview: buildPendingQueuePreview(entry.content),
      enqueuedAt: entry.enqueuedAt,
      position: idx + 1,
      canSteer: !isChannelBlocked,
    }));
  };

  const syncBusyQueueForChannel = (
    target: DmWakeTarget,
    wakeKey: string,
    channelId: string,
    messages: readonly GroupMessageRecord[],
  ): void => {
    const selfPeerId = getSelfPeerId();
    const scopeKey = buildQueueScopeKey(wakeKey, channelId);
    const cancelledSet = cancelledQueueMsgUids.get(scopeKey);
    const { agentId, agentName } = resolveQueueAgentDisplay(target);
    let added = false;
    for (const msg of messages) {
      if (isStatusDeliveryMessage(msg)) continue;
      if (cancelledSet?.has(msg.msgUid)) continue;
      const dedupKey = buildQueueEntryDedupKey(wakeKey, channelId, msg.msgUid);
      if (pendingQueueKeyToId.has(dedupKey)) continue;
      const queueId = `pq_${crypto.randomUUID()}`;
      pendingQueueSeq += 1;
      const entry: InternalPendingQueueEntry = {
        queueId,
        channelId,
        wakeKey,
        target: {
          taskId: target.taskId,
          ...(target.sessionId ? { sessionId: target.sessionId } : {}),
          ...(target.agentId ? { agentId: target.agentId } : {}),
        },
        msgUid: msg.msgUid,
        sortKey: msg.sortKey,
        agentId,
        agentName,
        nodeId: selfPeerId,
        content: msg.content,
        edited: false,
        steered: false,
        priority: 0,
        enqueuedAt: new Date(now()).toISOString(),
        seq: pendingQueueSeq,
      };
      pendingQueueById.set(queueId, entry);
      pendingQueueKeyToId.set(dedupKey, queueId);
      added = true;
    }
    if (added) {
      groupChatService.broadcastPendingQueueUpdate?.(channelId, listPendingQueue(channelId));
    }
  };

  const clearDeliveredPendingQueueEntries = (
    wakeKey: string,
    channelId: string,
    deliveredUids: ReadonlySet<string>,
  ): void => {
    let removedAny = false;
    for (const msgUid of deliveredUids) {
      const dedupKey = buildQueueEntryDedupKey(wakeKey, channelId, msgUid);
      const queueId = pendingQueueKeyToId.get(dedupKey);
      if (!queueId) continue;
      pendingQueueKeyToId.delete(dedupKey);
      pendingQueueById.delete(queueId);
      removedAny = true;
    }
    if (removedAny) {
      groupChatService.broadcastPendingQueueUpdate?.(channelId, listPendingQueue(channelId));
    }
  };

  const applyPendingQueueOverridesForDispatch = (
    wakeKey: string,
    channelId: string,
    messages: GroupMessageRecord[],
  ): GroupMessageRecord[] => {
    const entryByUid = new Map<string, InternalPendingQueueEntry>();
    let hasSteered = false;
    for (const msg of messages) {
      const queueId = pendingQueueKeyToId.get(buildQueueEntryDedupKey(wakeKey, channelId, msg.msgUid));
      if (!queueId) continue;
      const entry = pendingQueueById.get(queueId);
      if (!entry) continue;
      entryByUid.set(msg.msgUid, entry);
      if (entry.steered) hasSteered = true;
    }
    const mapped = messages.map((msg) => {
      const entry = entryByUid.get(msg.msgUid);
      if (entry && entry.edited) {
        return { ...msg, content: entry.content };
      }
      return msg;
    });
    if (!hasSteered) return mapped;
    return [...mapped].sort((a, b) => {
      const ea = entryByUid.get(a.msgUid);
      const eb = entryByUid.get(b.msgUid);
      const pa = ea ? ea.priority : 0;
      const pb = eb ? eb.priority : 0;
      if (pa !== pb) return pa - pb;
      return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0;
    });
  };

  const updatePendingQueueItem = (
    channelId: string,
    queueId: string,
    content: string,
  ): GroupPendingQueueItem => {
    const cleanChannelId = channelId.trim();
    const cleanQueueId = queueId.trim();
    pruneStalePendingQueueForChannel(cleanChannelId);
    const entry = pendingQueueById.get(cleanQueueId);
    if (!entry || entry.channelId !== cleanChannelId) {
      throw new AppError(`Pending queue item "${cleanQueueId}" not found in channel "${cleanChannelId}"`, {
        code: 'QUEUE_ITEM_NOT_FOUND',
        statusCode: 404,
      });
    }
    entry.content = content;
    entry.edited = true;
    const items = listPendingQueue(cleanChannelId);
    groupChatService.broadcastPendingQueueUpdate?.(cleanChannelId, items);
    const updated = items.find((item) => item.queueId === cleanQueueId);
    if (!updated) {
      throw new AppError(`Pending queue item "${cleanQueueId}" not found in channel "${cleanChannelId}"`, {
        code: 'QUEUE_ITEM_NOT_FOUND',
        statusCode: 404,
      });
    }
    return updated;
  };

  const deletePendingQueueItem = (
    channelId: string,
    queueId: string,
  ): { removed: boolean; queueId: string } => {
    const cleanChannelId = channelId.trim();
    const cleanQueueId = queueId.trim();
    pruneStalePendingQueueForChannel(cleanChannelId);
    const entry = pendingQueueById.get(cleanQueueId);
    if (!entry || entry.channelId !== cleanChannelId) {
      return { removed: false, queueId: cleanQueueId };
    }

    pendingQueueById.delete(cleanQueueId);
    pendingQueueKeyToId.delete(buildQueueEntryDedupKey(entry.wakeKey, entry.channelId, entry.msgUid));
    recordCancelledQueueMsgUid(entry.wakeKey, entry.channelId, entry.msgUid);

    const isProjectCh = isProjectGroupChannelId(cleanChannelId);
    if (isProjectCh) {
      const triggerKey = buildProjectTriggerKey(entry.wakeKey, cleanChannelId);
      const triggerSet = pendingProjectGroupTriggerUids.get(triggerKey);
      if (triggerSet) {
        triggerSet.delete(entry.msgUid);
        if (triggerSet.size === 0) {
          pendingProjectGroupTriggerUids.delete(triggerKey);
        }
      }
    } else if (cleanChannelId === MAIN_GROUP_CHANNEL_ID) {
      const mentionSet = pendingMainGroupMentionUids.get(entry.wakeKey);
      if (mentionSet) {
        mentionSet.delete(entry.msgUid);
        if (mentionSet.size === 0) {
          pendingMainGroupMentionUids.delete(entry.wakeKey);
        }
      }
    }

    let hasRemainingInScope = false;
    for (const candidate of pendingQueueById.values()) {
      if (candidate.wakeKey === entry.wakeKey && candidate.channelId === cleanChannelId) {
        hasRemainingInScope = true;
        break;
      }
    }
    if (!hasRemainingInScope) {
      const selfPeerId = getSelfPeerId();
      const { cleanPinnedSession: effectiveSessionId, cleanAgentId } = resolveWakeTargetSessionState(
        entry.target.taskId,
        entry.target.sessionId,
        entry.target.agentId,
      );
      const targetReaderId = getReaderIdForTarget(
        selfPeerId,
        entry.target.taskId,
        effectiveSessionId,
        cleanAgentId,
      );
      if (isProjectCh) {
        const triggerSet = pendingProjectGroupTriggerUids.get(buildProjectTriggerKey(entry.wakeKey, cleanChannelId));
        if (!triggerSet || triggerSet.size === 0) {
          clearChannelPending(entry.wakeKey, cleanChannelId);
        }
      } else if (cleanChannelId === MAIN_GROUP_CHANNEL_ID) {
        const mentionSet = pendingMainGroupMentionUids.get(entry.wakeKey);
        if (!mentionSet || mentionSet.size === 0) {
          clearChannelPending(entry.wakeKey, cleanChannelId);
        }
      } else {
        const cancelledSet = cancelledQueueMsgUids.get(buildQueueScopeKey(entry.wakeKey, cleanChannelId));
        const rawUnread = groupChatService.repository.listUnreadForReader(targetReaderId, {
          channelId: cleanChannelId,
          limit: MAX_CANCELLED_QUEUE_UIDS_PER_SCOPE,
        });
        const unreadStillActive = rawUnread.filter((msg) => {
          if (isStatusDeliveryMessage(msg)) return false;
          if (cancelledSet?.has(msg.msgUid)) return false;
          if (
            !effectiveSessionId
            && !cleanAgentId
            && entry.target.taskId === OWNER_TASK_ID
            && msg.senderType === 'owner'
          ) {
            return false;
          }
          if (msg.nodeId === selfPeerId && (msg.senderType === 'owner' || msg.senderType === 'member')) {
            if (cleanAgentId && msg.agentId === cleanAgentId) return false;
            if (
              effectiveSessionId
              && msg.sessionId?.toLowerCase() === effectiveSessionId.toLowerCase()
            ) {
              return false;
            }
            if (!effectiveSessionId && !cleanAgentId && msg.taskId === entry.target.taskId) {
              return false;
            }
          }
          return true;
        });
        if (unreadStillActive.length === 0) {
          let maxCursorSortKey = entry.sortKey;
          for (const msg of rawUnread) {
            if (msg.sortKey > maxCursorSortKey) {
              maxCursorSortKey = msg.sortKey;
            }
          }
          groupChatService.repository.setCursor(targetReaderId, maxCursorSortKey, cleanChannelId);
          clearChannelPending(entry.wakeKey, cleanChannelId);
        }
      }
    }

    groupChatService.broadcastPendingQueueUpdate?.(cleanChannelId, listPendingQueue(cleanChannelId));
    return { removed: true, queueId: cleanQueueId };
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
        const bySession = agentsRepository.getAgentBySession?.(event.provider, invalidId, getSelfPeerId());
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
    const {
      cleanAgentId,
      effectiveRawPinnedSession,
      agentRecord,
      cleanPinnedSession,
      wakeKey,
    } = resolveWakeTargetSessionState(taskId, pinnedSessionId, agentId);
    // P1-4 double-lock: never wake or cold-launch an archived local agent.
    if ((cleanAgentId && !agentRecord) || agentRecord?.status === 'archived') {
      if (preferredChannelId) {
        clearChannelPending(wakeKey, preferredChannelId);
      }
      pendingWakeups.delete(wakeKey);
      return { status: 'skipped_no_target', pendingCount: 0 };
    }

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
      const selfPeerId = getSelfPeerId();
      const readerId = getReaderIdForTarget(selfPeerId, taskId, cleanPinnedSession, cleanAgentId);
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
            msg.nodeId === selfPeerId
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
      const activeProjectMembersByChannel = new Map<string, ActiveProjectMemberLike[]>();
      const recipientAgentId = cleanAgentId || agentRecord?.id || undefined;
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
          const mentionUids = pendingMainGroupMentionUids.get(wakeKey);
          if (!mentionUids || mentionUids.size === 0) {
            list = [];
          } else {
            const loaded: GroupMessageRecord[] = [];
            for (const msgUid of [...mentionUids]) {
              const found = groupChatService.repository.getMessageByUid(msgUid);
              if (
                found
                && found.channelId === MAIN_GROUP_CHANNEL_ID
                && found.senderType !== 'system'
                && found.kind !== 'system_fallback'
              ) {
                loaded.push(found);
              } else {
                mentionUids.delete(msgUid);
              }
            }
            if (mentionUids.size === 0) pendingMainGroupMentionUids.delete(wakeKey);
            list = filterOutSelfMessages(
              loaded.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0)),
            );
          }
        } else if (isMainGroupPinnedOwner) {
          // Prefer exact triggering main-group mention UIDs (user/member/peer-Friday/system_fallback)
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
          const mergedByUid = new Map<string, GroupMessageRecord>();
          const mentionUids = pendingMainGroupMentionUids.get(wakeKey);
          if (mentionUids && mentionUids.size > 0) {
            for (const msg of unreadFromOwnerCursor) {
              mergedByUid.set(msg.msgUid, msg);
            }
            for (const msgUid of [...mentionUids]) {
              if (mergedByUid.has(msgUid)) continue;
              const found = groupChatService.repository.getMessageByUid(msgUid);
              const isSelfOwnerMessage = Boolean(
                found
                && found.senderType === 'owner'
                && found.nodeId === selfPeerId
                && (
                  (cleanAgentId && found.agentId ? found.agentId === cleanAgentId : false)
                  || (cleanPinnedSession && found.sessionId
                    ? found.sessionId.toLowerCase() === cleanPinnedSession.toLowerCase()
                    : !cleanPinnedSession && !cleanAgentId)
                ),
              );
              if (found && found.channelId === MAIN_GROUP_CHANNEL_ID && !isSelfOwnerMessage) {
                mergedByUid.set(found.msgUid, found);
              } else {
                mentionUids.delete(msgUid);
              }
            }
            if (mentionUids.size === 0) pendingMainGroupMentionUids.delete(wakeKey);
          } else {
            for (const msg of unreadFromOwnerCursor) {
              mergedByUid.set(msg.msgUid, msg);
            }
          }
          list = [...mergedByUid.values()].sort((a, b) =>
            a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0,
          );
        } else {
          const isProjectCh = isProjectGroupChannelId(ch);
          const isDmCh = ch !== MAIN_GROUP_CHANNEL_ID && !isProjectCh;
          const projectTriggerKey = isProjectCh ? buildProjectTriggerKey(wakeKey, ch) : '';
          if (isDmCh) {
            // P1-5: Re-check persisted/synced pause state right before flushing queued/debounced DM wakeups.
            const latestDmChannel = groupChatService.repository.getChannelById(ch) as ChannelWithAutoWakePause | null;
            if (latestDmChannel?.autoWakePausedAt && isAgentToAgentDm(latestDmChannel)) {
              clearChannelPending(wakeKey, ch);
              continue;
            }
          }
          if (isProjectCh) {
            const latestProjectChannel = groupChatService.repository.getChannelById(ch);
            if (!latestProjectChannel || !isTargetStillInProjectChannel(latestProjectChannel, selfPeerId, taskId, cleanPinnedSession, cleanAgentId)) {
              pendingProjectGroupTriggerUids.delete(projectTriggerKey);
              clearChannelPending(wakeKey, ch);
              continue;
            }
            const projectRef = resolveProjectChannelRef(latestProjectChannel);
            if (projectRef && projectRef.projectNodeId === selfPeerId && typeof tasksService.listTaskMembers === 'function') {
              try {
                const activeMembers = await tasksService.listTaskMembers(projectRef.projectId, { includeUnbound: false });
                activeProjectMembersByChannel.set(ch, activeMembers);
                const stillActiveMember = activeMembers.some((member) => {
                  const memberNodeId = member.agentNodeId?.trim();
                  if (memberNodeId && memberNodeId !== selfPeerId) {
                    return false;
                  }
                  if (recipientAgentId) {
                    return member.agentId === recipientAgentId;
                  }
                  const memberSession = member.agent?.sessionId?.trim().toLowerCase() || '';
                  if (cleanPinnedSession && memberSession) {
                    return memberSession === cleanPinnedSession.toLowerCase();
                  }
                  if (taskId === OWNER_TASK_ID) {
                    return isCoordinatorAgentId(member.agentId, {
                      isCoordinator: member.agent?.isCoordinator,
                    });
                  }
                  return member.agentId === taskId || (!cleanPinnedSession && !memberSession);
                });
                if (!stillActiveMember) {
                  pendingProjectGroupTriggerUids.delete(projectTriggerKey);
                  clearChannelPending(wakeKey, ch);
                  continue;
                }
              } catch {
                // If task no longer exists or is synthetic in isolated unit tests, rely on latestProjectChannel.participants above.
              }
            }
          }

          const recordedTriggerUids = isProjectCh ? pendingProjectGroupTriggerUids.get(projectTriggerKey) : undefined;
          if (isProjectCh && recordedTriggerUids && recordedTriggerUids.size > 0) {
            const loadedTriggers: GroupMessageRecord[] = [];
            for (const msgUid of [...recordedTriggerUids]) {
              const found = groupChatService.repository.getMessageByUid(msgUid);
              if (found && found.channelId === ch && found.senderType !== 'system') {
                loadedTriggers.push(found);
              } else {
                recordedTriggerUids.delete(msgUid);
              }
            }
            if (recordedTriggerUids.size === 0) {
              pendingProjectGroupTriggerUids.delete(projectTriggerKey);
            }
            list = filterOutSelfMessages(
              loadedTriggers.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0)),
            );
            if (list.length > 0) {
              const earliestTriggerSortKey = list[0].sortKey;
              const readerCursor = groupChatService.repository.getCursor(readerId, ch);
              projectSkippedCount = groupChatService.repository.countChannelMessages({
                channelId: ch,
                afterCursor: readerCursor.lastReadSortKey || undefined,
                beforeCursor: earliestTriggerSortKey,
                excludeSenderTypes: ['system'],
              });
              projectHasEarlierHistory =
                projectSkippedCount > 0
                || groupChatService.repository.countChannelMessages({
                  channelId: ch,
                  beforeCursor: earliestTriggerSortKey,
                  excludeSenderTypes: ['system'],
                }) > 0;
            }
          } else if (isDmCh && !groupChatService.repository.getCursor(readerId, ch).lastReadSortKey) {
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
                beforeCursor: list[0].sortKey,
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
                  beforeCursor: list[0].sortKey,
                  excludeSenderTypes: ['system'],
                }) > 0;
            }
          }
        }
        const cancelledForChannel = cancelledQueueMsgUids.get(buildQueueScopeKey(wakeKey, ch));
        list = list.filter(
          (msg) => !isStatusDeliveryMessage(msg) && !(cancelledForChannel?.has(msg.msgUid)),
        );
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

      // Preserve exact wakeKey invariant: `buildWakeTargetKey(targetForQueue) === wakeKey`.
      const targetForQueue: DmWakeTarget = {
        taskId,
        ...(effectiveRawPinnedSession ? { sessionId: effectiveRawPinnedSession } : {}),
        ...(cleanAgentId ? { agentId: cleanAgentId } : {}),
      };

      // Defer wakeup whenever the targeted PTY (or task for task-level DM) is mid-turn or user is typing.
      const busyOrTypingSnapshot = relevantSnapshots.find(
        (snapshot) => snapshot.alive && (snapshot.busy || snapshot.state === 'running' || snapshot.userTypingActive),
      );
      if (busyOrTypingSnapshot) {
        markChannelPending(wakeKey, selectedChannelId);
        syncBusyQueueForChannel(targetForQueue, wakeKey, selectedChannelId, unread);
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
      const targetProvider: DispatchProvider | null = agentDefaultProvider ?? (idleLiveSnapshot && isDispatchProvider(idleLiveSnapshot.provider)
        ? idleLiveSnapshot.provider
        : boundSession && isDispatchProvider(boundSession.provider)
          ? boundSession.provider
          : dbSessionProvider
            ?? (isDmChannel || isProjectGroupChannel || isMainGroupMemberMention || isMainGroupPinnedOwner ? 'agy' : null));
      const targetSessionId = isUnboundAgentLaunch
        ? undefined
        : (cleanPinnedSession ?? idleLiveSnapshot?.sessionId ?? boundSession?.id ?? undefined);

      if (!targetProvider) {
        clearChannelPending(wakeKey, selectedChannelId);
        return { status: 'skipped_no_target', pendingCount: unread.length };
      }

      let latestProjectChannelRecord: GroupChannelRecord | null = null;
      if (isProjectGroupChannel) {
        latestProjectChannelRecord = groupChatService.repository.getChannelById(selectedChannelId);
      }
      const projectChannelTitle = isProjectGroupChannel
        ? (latestProjectChannelRecord?.title || selectedChannelId)
        : '';
      const selectedProjectRef = isProjectGroupChannel
        ? resolveProjectChannelRef(latestProjectChannelRecord ?? { id: selectedChannelId })
        : null;
      const isCrossNodeProject = Boolean(selectedProjectRef && selectedProjectRef.projectNodeId !== selfPeerId);
      let projectContextTask: WorkbenchTaskRecord | null = null;
      if (isProjectGroupChannel && !isCrossNodeProject) {
        if (selectedProjectRef) {
          projectContextTask =
            task && task.id === selectedProjectRef.projectId
              ? task
              : await tasksService.readTask(selectedProjectRef.projectId).catch(() => null);
        } else {
          projectContextTask = task;
        }
      }
      let activeMembersForSelectedProject = isProjectGroupChannel
        ? activeProjectMembersByChannel.get(selectedChannelId)
        : undefined;
      if (
        isProjectGroupChannel
        && !isCrossNodeProject
        && !activeMembersForSelectedProject
        && selectedProjectRef
        && typeof tasksService.listTaskMembers === 'function'
      ) {
        activeMembersForSelectedProject = await tasksService
          .listTaskMembers(selectedProjectRef.projectId, { includeUnbound: false })
          .catch(() => undefined);
      }
      // B40-B2/B3: Bounded wait (up to 6s) for pending cross-node image blobs before building
      // the wakeup prompt, then re-hydrate messages so `artifacts` carry local readable paths.
      const blobWait = typeof groupChatService.waitForMessageBlobsReady === 'function'
        ? await groupChatService.waitForMessageBlobsReady(unread, {
            maxWaitMs: blobWaitMaxMs,
            pollIntervalMs: blobWaitPollIntervalMs,
          })
        : { allReady: true, pendingSha256s: [] };
      const hydratedUnreadRaw = typeof groupChatService.hydrateMessages === 'function'
        ? groupChatService.hydrateMessages(unread)
        : unread;
      const hydratedUnread = applyPendingQueueOverridesForDispatch(
        wakeKey,
        selectedChannelId,
        hydratedUnreadRaw,
      );
      const recipientMemberRole = isProjectGroupChannel
        ? resolveRecipientProjectMemberRole({
            activeMembers: activeMembersForSelectedProject,
            channel: latestProjectChannelRecord,
            selfPeerId,
            recipientAgentId,
            pinnedSessionId: cleanPinnedSession,
            taskId,
          })
        : 'member';
      const projectOwnerNodeName = isProjectGroupChannel && isCrossNodeProject
        ? resolveProjectOwnerNodeName(
            selectedProjectRef?.projectNodeId,
            latestProjectChannelRecord,
            hydratedUnread,
          )
        : null;
      const promptNowMs = now();
      const basePrompt = !isDmChannel && !isProjectGroupChannel && taskId === OWNER_TASK_ID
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
                memberRole: recipientMemberRole,
                projectId: selectedProjectRef?.projectId ?? projectContextTask?.id ?? null,
                projectDir: isCrossNodeProject ? null : (projectContextTask?.taskDir ?? null),
                projectNodeId: selectedProjectRef?.projectNodeId ?? null,
                projectNodeName: projectOwnerNodeName,
                isCrossNodeProject,
                repos: isCrossNodeProject ? [] : (projectContextTask?.repos ?? []),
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
      const prompt = blobWait.allReady
        ? basePrompt
        : `${basePrompt}\n（注：图片仍在同步中，可稍后重调 read_group_messages 获取最新本地路径）`;
      const cwd = agentRecord
        ? resolveAgentLaunchCwd(agentRecord)
        : task ? resolveTaskLaunchCwd(task, workbenchRoot, { isNewSession: !targetSessionId }) : workbenchRoot;
      const maxSortKey = unread.reduce(
        (max, msg) => (msg.sortKey > max ? msg.sortKey : max),
        unread[0].sortKey,
      );
      const latestChannelSortKey = groupChatService.repository.getLatestSortKey(selectedChannelId);
      const baselineSortKey = latestChannelSortKey > maxSortKey ? latestChannelSortKey : maxSortKey;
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
              isCoordinatorAgentId(a.id, { isCoordinator: a.isCoordinator }),
            );
            const matchedCoord =
              localCoords.find((a) => a.id === OWNER_TASK_ID || a.id.endsWith('-high'))
              ?? localCoords[0];
            targetAgentId = matchedCoord?.id;
          }
        }

        if (targetAgentId) {
          safeUpdateAgentSession(targetAgentId, cleanBoundId, boundProvider);
          // Mirror cursor onto the new session readerId so the next wakeup does not replay this triggering message.
          groupChatService.repository.setCursor(
            buildSessionParticipantKey(selfPeerId, taskId, cleanBoundId),
            maxSortKey,
            selectedChannelId,
          );
        }
      };

      const dispatchRequestedAt = now();
      const dispatchAgentId = cleanAgentId || agentRecord?.id;
      const displayAgentName =
        agentRecord?.name?.trim()
        || (taskId === OWNER_TASK_ID ? OWNER_DISPLAY_NAME : task?.title?.trim() || dispatchAgentId || taskId);
      let wakeupFailureNotified = false;
      let earlyInjectionAbortReason: 'exited' | 'timeout' | null = null;
      let latestSessionIdForAlert: string | null = targetSessionId ?? null;
      const emitSanitizedWakeupFailure = (
        cause: WakeupFailureCause,
        details?: { exitCode?: number | null; signal?: number | null; recentOutput?: string | null },
      ): void => {
        if (wakeupFailureNotified) return;
        wakeupFailureNotified = true;
        groupChatService.emitMemberErrorNotification?.({
          channelId: selectedChannelId,
          taskId,
          taskTitle: task?.title ?? null,
          agentId: dispatchAgentId ?? null,
          sessionId: latestSessionIdForAlert,
          provider: targetProvider,
          senderName: displayAgentName,
          title: `${displayAgentName} 唤醒失败`,
          body: formatSanitizedWakeupFailureBody(cause, details),
        });
      };

      const result = dispatchPty({
        taskId,
        ...(dispatchAgentId ? { agentId: dispatchAgentId } : {}),
        activeChannelId: selectedChannelId,
        provider: targetProvider,
        sessionId: targetSessionId,
        cwd,
        prompt,
        onSessionBound: (boundId) => {
          latestSessionIdForAlert = boundId.trim() || latestSessionIdForAlert;
          persistNewlyBoundSession(boundId, targetProvider);
        },
        onInjectionAborted: (reason) => {
          if (reason === 'exited' || reason === 'timeout') {
            earlyInjectionAbortReason = reason;
            emitSanitizedWakeupFailure(reason === 'timeout' ? 'startup_timeout' : 'pty_exited');
            if (activeDeliveryConfirmation) {
              activeDeliveryConfirmation.errorNotified = true;
              deliveryConfirmation.cancel(activeDeliveryConfirmation.confirmKey);
            }
          }
        },
      });

      if (result.status === 'busy') {
        markChannelPending(wakeKey, selectedChannelId);
        syncBusyQueueForChannel(targetForQueue, wakeKey, selectedChannelId, unread);
        return { status: 'queued_busy', pendingCount: unread.length };
      }

      clearDeliveredPendingQueueEntries(
        wakeKey,
        selectedChannelId,
        new Set(unread.map((msg) => msg.msgUid)),
      );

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
        const triggerUids = pendingProjectGroupTriggerUids.get(triggerKey);
        if (triggerUids) {
          for (const delivered of unread) {
            triggerUids.delete(delivered.msgUid);
          }
          if (triggerUids.size === 0) {
            pendingProjectGroupTriggerUids.delete(triggerKey);
            groupChatService.repository.setCursor(cursorReaderId, baselineSortKey, selectedChannelId);
            clearChannelPending(wakeKey, selectedChannelId);
          } else {
            groupChatService.repository.setCursor(cursorReaderId, maxSortKey, selectedChannelId);
            markChannelPending(wakeKey, selectedChannelId);
          }
        } else {
          groupChatService.repository.setCursor(cursorReaderId, baselineSortKey, selectedChannelId);
          clearChannelPending(wakeKey, selectedChannelId);
        }
      } else if (isMainGroupMemberMention || isMainGroupPinnedOwner) {
        groupChatService.repository.setCursor(cursorReaderId, maxSortKey, selectedChannelId);
        const mentionUids = pendingMainGroupMentionUids.get(wakeKey);
        if (mentionUids) {
          for (const delivered of unread) {
            mentionUids.delete(delivered.msgUid);
          }
          if (mentionUids.size === 0) {
            pendingMainGroupMentionUids.delete(wakeKey);
            clearChannelPending(wakeKey, selectedChannelId);
          } else {
            markChannelPending(wakeKey, selectedChannelId);
          }
        } else {
          clearChannelPending(wakeKey, selectedChannelId);
        }
      } else {
        const updatedCursor = groupChatService.repository.setCursor(cursorReaderId, maxSortKey, selectedChannelId);
        const cancelledAfterDispatch = cancelledQueueMsgUids.get(buildQueueScopeKey(wakeKey, selectedChannelId));
        const remainingUnread = filterOutHistoricalReplays(
          filterOutSelfMessages(
            groupChatService.repository.listUnreadForReader(readerId, {
              channelId: selectedChannelId,
              excludeSenderTypes: !cleanPinnedSession && !cleanAgentId && taskId === OWNER_TASK_ID ? ['owner'] : [],
              excludeSenderTaskId: cleanPinnedSession || cleanAgentId ? null : taskId,
              limit: 20,
            }),
          ),
          updatedCursor,
        ).filter((msg) => !isStatusDeliveryMessage(msg) && !(cancelledAfterDispatch?.has(msg.msgUid)));
        if (remainingUnread.length > 0) {
          markChannelPending(wakeKey, selectedChannelId);
        } else {
          clearChannelPending(wakeKey, selectedChannelId);
        }
      }

      const effectiveDispatchedSessionId = result.sessionId || targetSessionId;
      latestSessionIdForAlert = effectiveDispatchedSessionId ?? latestSessionIdForAlert;
      if (!earlyInjectionAbortReason) {
        activeDeliveryConfirmation = deliveryConfirmation.schedule({
          agentId: dispatchAgentId,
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
          baselineSortKey,
          baselineAgyLastModifiedMs,
          baselineClaudeStatusUpdatedAt,
          onSessionBound: (boundId) => {
            latestSessionIdForAlert = boundId.trim() || latestSessionIdForAlert;
            persistNewlyBoundSession(boundId, result.provider);
          },
          onWakeupFailed: (failure) => {
            emitSanitizedWakeupFailure(failure.cause, {
              exitCode: failure.exitCode,
              signal: failure.signal,
              recentOutput: failure.recentOutput,
            });
          },
        });
      }
      wakeupFailureBackoff.delete(wakeKey);
      return {
        status: 'dispatched',
        deliveredCount: unread.length,
        maxSortKey,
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

  const steerPendingQueueItem = async (
    channelId: string,
    queueId: string,
  ): Promise<{ steered: boolean; queueId: string; items: GroupPendingQueueItem[] }> => {
    const cleanChannelId = channelId.trim();
    const cleanQueueId = queueId.trim();
    pruneStalePendingQueueForChannel(cleanChannelId);
    const entry = pendingQueueById.get(cleanQueueId);
    if (!entry || entry.channelId !== cleanChannelId) {
      throw new AppError(`Pending queue item "${cleanQueueId}" not found in channel "${cleanChannelId}"`, {
        code: 'QUEUE_ITEM_NOT_FOUND',
        statusCode: 404,
      });
    }
    const channel = groupChatService.repository.getChannelById(cleanChannelId) as ChannelWithAutoWakePause | null;
    if (channel?.autoWakePausedAt) {
      return {
        steered: false,
        queueId: cleanQueueId,
        items: listPendingQueue(cleanChannelId),
      };
    }

    steerPriorityCursor -= 1;
    entry.priority = steerPriorityCursor;
    entry.steered = true;
    markChannelPending(entry.wakeKey, cleanChannelId);
    if (isProjectGroupChannelId(cleanChannelId)) {
      const triggerKey = buildProjectTriggerKey(entry.wakeKey, cleanChannelId);
      let triggerSet = pendingProjectGroupTriggerUids.get(triggerKey);
      if (!triggerSet) {
        triggerSet = new Set<string>();
        pendingProjectGroupTriggerUids.set(triggerKey, triggerSet);
      }
      for (const candidate of pendingQueueById.values()) {
        if (candidate.wakeKey === entry.wakeKey && candidate.channelId === cleanChannelId) {
          triggerSet.add(candidate.msgUid);
        }
      }
    } else if (cleanChannelId === MAIN_GROUP_CHANNEL_ID) {
      let mentionSet = pendingMainGroupMentionUids.get(entry.wakeKey);
      if (!mentionSet) {
        mentionSet = new Set<string>();
        pendingMainGroupMentionUids.set(entry.wakeKey, mentionSet);
      }
      for (const candidate of pendingQueueById.values()) {
        if (candidate.wakeKey === entry.wakeKey && candidate.channelId === cleanChannelId) {
          mentionSet.add(candidate.msgUid);
        }
      }
    }

    // Attempt an immediate flush if the target PTY just became idle; if still busy,
    // the steered entry stays promoted at position 1 to be injected first on next turn.
    await flushTaskWakeup(
      entry.target.taskId,
      cleanChannelId,
      entry.target.sessionId,
      entry.target.agentId,
    );
    const items = listPendingQueue(cleanChannelId);
    groupChatService.broadcastPendingQueueUpdate?.(cleanChannelId, items);
    return {
      steered: true,
      queueId: cleanQueueId,
      items,
    };
  };

  groupChatService.setPendingQueueController?.({
    listPendingQueue,
    updatePendingQueueItem,
    deletePendingQueueItem,
    steerPendingQueueItem,
  });

  const scheduleTargetWakeup = (
    target: DmWakeTarget,
    channelId: string,
    triggerMessage?: GroupMessageRecord,
  ): void => {
    const wakeKey = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
    markChannelPending(wakeKey, channelId);
    if (triggerMessage && !isStatusDeliveryMessage(triggerMessage) && isTargetPtyCurrentlyBusy(target)) {
      syncBusyQueueForChannel(target, wakeKey, channelId, [triggerMessage]);
    }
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

  const persistChannelAutoWakePause = (
    channel: GroupChannelRecord,
    pausedAt: string | null,
    reason: string | null,
  ): ChannelWithAutoWakePause => {
    const repo = groupChatService.repository as GroupChatRepositoryWithAutoWakePause;
    let updatedFromDb: ChannelWithAutoWakePause | null = null;
    if (typeof repo.setChannelAutoWakePause === 'function') {
      try {
        updatedFromDb = repo.setChannelAutoWakePause(channel.id, pausedAt, reason);
      } catch (error: unknown) {
        console.warn('[WARN] GroupChat failed to persist channel auto-wake pause state:', error);
      }
    }
    if (pausedAt) {
      pausedChannelIds.add(channel.id);
    } else {
      pausedChannelIds.delete(channel.id);
    }
    if (syncService) {
      const latest = (groupChatService.repository.getChannelById(channel.id) ?? updatedFromDb ?? channel) as ChannelWithAutoWakePause;
      const rev = syncService.repository.getNextChannelRev(channel.id);
      const nowIso = new Date().toISOString();
      try {
        syncService.emitLocalOp({
          domain: 'channel',
          entityKey: channel.id,
          opType: 'upsert',
          payload: {
            id: latest.id,
            kind: latest.kind,
            title: latest.title,
            avatar: latest.avatar ?? null,
            projectNodeId: latest.projectNodeId ?? null,
            projectId: latest.projectId ?? null,
            projectStatus: latest.projectStatus ?? null,
            participants: latest.participants,
            autoWakePausedAt: pausedAt,
            autoWakePauseReason: reason,
            ...(pausedAt === null ? { autoWakeResumed: true } : {}),
            rev,
            createdAt: latest.createdAt ?? nowIso,
            updatedAt: nowIso,
          },
          suppressLiveWakeup: true,
        });
      } catch (error: unknown) {
        console.warn('[WARN] GroupChat failed to emit channel auto-wake pause sync op:', error);
      }
    }
    const latestAfter = (groupChatService.repository.getChannelById(channel.id) ?? updatedFromDb ?? channel) as ChannelWithAutoWakePause;
    return {
      ...latestAfter,
      autoWakePausedAt: pausedAt,
      autoWakePauseReason: reason,
    };
  };

  /** Resumes automatic wakeup on a circuit-broken DM/project channel, resets its hop window, and broadcasts sync. */
  const resumeChannelAutoWakeup = (channelId: string): { channel: ChannelWithAutoWakePause } | null => {
    const cleanChannelId = channelId.trim();
    if (!cleanChannelId) return null;
    const channel = groupChatService.repository.getChannelById(cleanChannelId);
    if (!channel) return null;
    dmHopStates.delete(cleanChannelId);
    if (cleanChannelId === MAIN_GROUP_CHANNEL_ID) {
      const pairPrefix = `${MAIN_GROUP_CHANNEL_ID}::pair::`;
      for (const key of [...dmHopStates.keys()]) {
        if (key.startsWith(pairPrefix)) {
          dmHopStates.delete(key);
        }
      }
    }
    const updated = persistChannelAutoWakePause(channel, null, null);
    return { channel: updated };
  };

  const checkAndUpdateAgentDmLoopGuard = (
    message: GroupMessageRecord,
    channel: ChannelWithAutoWakePause,
    options: { hasLocalTargets: boolean },
  ): { allowed: boolean } => {
    if (!isAgentToAgentDm(channel)) {
      return { allowed: true };
    }

    // Explicit human intervention resets the loop circuit breaker.
    if (message.senderType === 'user') {
      dmHopStates.delete(channel.id);
      return { allowed: true };
    }

    if (message.senderType !== 'member' && message.senderType !== 'owner') {
      return { allowed: true };
    }

    // Respect persisted / cross-node synced pause state immediately (even after restart or remote trip).
    if (channel.autoWakePausedAt) {
      return { allowed: false };
    }

    const currentTime = now();
    let state = dmHopStates.get(channel.id);
    if (!state || currentTime - state.windowStartAt > agentDmHopWindowMs) {
      pruneDmHopStates(currentTime);
      state = { hops: 0, windowStartAt: currentTime, paused: false };
      dmHopStates.set(channel.id, state);
    }

    state.hops += 1;
    // Strict boundary: <= maxAgentDmHops (default 30) NEVER breaks; only > maxAgentDmHops trips.
    if (state.hops <= maxAgentDmHops) {
      return { allowed: true };
    }

    // Only the node actually waking a local recipient emits the single persisted pause + main-group alert
    // so cross-node A <-> B DMs never post duplicate alerts from both machines.
    if (options.hasLocalTargets && !state.paused) {
      state.paused = true;
      const pausedAtIso = new Date(currentTime).toISOString();
      const pauseReason = `已达自动协作上限（10 分钟超过 ${maxAgentDmHops} 轮），已暂停自动唤醒`;
      persistChannelAutoWakePause(channel, pausedAtIso, pauseReason);

      const participantsLabel = channel.participants.map((p) => p.label).join(' ↔ ') || channel.title;
      try {
        groupChatService.postSystemFallback({
          channelId: MAIN_GROUP_CHANNEL_ID,
          content: `@${OWNER_DISPLAY_NAME} 单聊「${participantsLabel}」（${channel.id}）在 10 分钟内连续自动互相唤醒已超过 ${maxAgentDmHops} 轮，已自动暂停该单聊自动唤醒以防止死循环，请查看并决定是否介入或点击「恢复自动唤醒」继续推进。`,
          mentions: [resolveLocalCoordinatorMentionId()],
          needsUserAttention: false,
        });
      } catch (error: unknown) {
        console.warn('[WARN] GroupChat failed to post DM loop circuit-breaker alert:', error);
      }
    }

    return { allowed: false };
  };

  const clearOnboardingDedupeForMember = (
    projectNodeId: string,
    projectId: string,
    agentNodeId: string,
    agentId: string,
  ): void => {
    recentOnboardingDispatches.delete(`${projectNodeId}::${projectId}::${agentNodeId}::${agentId}`);
  };

  const clearOffboardingStateForMember = (
    projectNodeId: string,
    projectId: string,
    agentNodeId: string,
    agentId: string,
  ): void => {
    const prefix = `${projectNodeId}::${projectId}::${agentNodeId}::${agentId}::`;
    for (const key of [...recentOffboardingDispatches.keys()]) {
      if (key.startsWith(prefix)) {
        recentOffboardingDispatches.delete(key);
      }
    }
    for (const [key, queuedOffboarding] of [...pendingOffboardings.entries()]) {
      if (
        (queuedOffboarding.projectNodeId?.trim() || getSelfPeerId()) === projectNodeId
        && queuedOffboarding.projectId.trim() === projectId
        && (queuedOffboarding.agentNodeId?.trim() || getSelfPeerId()) === agentNodeId
        && queuedOffboarding.agentId.trim() === agentId
      ) {
        pendingOffboardings.delete(key);
      }
    }
  };

  const dispatchLocalProjectOnboarding = async (
    input: ProjectOnboardingWakeupInput,
  ): Promise<ProjectOnboardingWakeupResult> => {
    const selfPeerId = getSelfPeerId();
    const cleanProjectId = input.projectId.trim();
    const cleanAgentId = input.agentId.trim();
    const onboardingChannel = groupChatService.repository.getChannelById(input.projectChannelId);
    const effectiveProjectNodeId = input.projectNodeId?.trim() || onboardingChannel?.projectNodeId?.trim() || selfPeerId;
    const isCrossNodeProject = effectiveProjectNodeId !== selfPeerId;
    const agentRecord = safeGetAgent(cleanAgentId);
    const pinnedSessionId = agentRecord?.sessionId?.trim() || undefined;
    const onboardingKey = buildWakeTargetKey(
      `${effectiveProjectNodeId}:${cleanProjectId}`,
      pinnedSessionId,
      cleanAgentId,
    );
    if (!cleanProjectId || !cleanAgentId || !agentRecord) {
      pendingOnboardings.delete(onboardingKey);
      return { status: 'skipped', reason: 'invalid_input' };
    }
    if (agentRecord.status === 'archived') {
      pendingOnboardings.delete(onboardingKey);
      return { status: 'skipped', reason: 'subtask_or_archived' };
    }
    if (
      cleanProjectId === OWNER_TASK_ID
      || isCoordinatorAgentId(cleanAgentId, { isCoordinator: agentRecord.isCoordinator })
    ) {
      pendingOnboardings.delete(onboardingKey);
      return { status: 'skipped', reason: 'owner_self' };
    }

    if (onboardingInFlightKeys.has(onboardingKey)) {
      pendingOnboardings.set(onboardingKey, input);
      return { status: 'queued_busy', agentId: cleanAgentId, projectId: cleanProjectId };
    }
    onboardingInFlightKeys.add(onboardingKey);
    try {
      const task = isCrossNodeProject
        ? null
        : await tasksService.readTask(cleanProjectId).catch(() => null);
      if (task && (task.parentId || task.status === 'archived')) {
        pendingOnboardings.delete(onboardingKey);
        return { status: 'skipped', reason: 'subtask_or_archived' };
      }

      const latestAgentRecord = safeGetAgent(cleanAgentId);
      if (!latestAgentRecord) {
        pendingOnboardings.delete(onboardingKey);
        return { status: 'skipped', reason: 'invalid_input' };
      }
      if (latestAgentRecord.status === 'archived') {
        pendingOnboardings.delete(onboardingKey);
        return { status: 'skipped', reason: 'subtask_or_archived' };
      }
      if (isCoordinatorAgentId(cleanAgentId, { isCoordinator: latestAgentRecord.isCoordinator })) {
        pendingOnboardings.delete(onboardingKey);
        return { status: 'skipped', reason: 'owner_self' };
      }

      const effectivePinnedSession = latestAgentRecord.sessionId?.trim() || undefined;
      const isUnboundAgentLaunch = !effectivePinnedSession;
      const matchingSnapshots: ManagedPtyStatusSnapshot[] = [];
      if (effectivePinnedSession) {
        const seenKeys = new Set<string>();
        const pushMatching = (snapshots: ManagedPtyStatusSnapshot[]) => {
          for (const snapshot of snapshots) {
            if (snapshot.sessionId?.toLowerCase() !== effectivePinnedSession.toLowerCase()) continue;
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
              session.id.toLowerCase() === effectivePinnedSession.toLowerCase()
              && isDispatchProvider(session.provider),
          )
        : undefined;
      const agentDefaultProvider = isDispatchProvider(latestAgentRecord.provider) ? latestAgentRecord.provider : null;
      const dbSessionProvider = !isUnboundAgentLaunch && effectivePinnedSession
        ? safeResolveSessionProvider(effectivePinnedSession)
        : null;
      const targetProvider: DispatchProvider =
        idleLiveSnapshot && isDispatchProvider(idleLiveSnapshot.provider)
          ? idleLiveSnapshot.provider
          : boundSession && isDispatchProvider(boundSession.provider)
            ? boundSession.provider
            : agentDefaultProvider ?? dbSessionProvider ?? 'agy';
      const targetSessionId = isUnboundAgentLaunch ? undefined : effectivePinnedSession;
      const dispatchTaskId = idleLiveSnapshot?.taskId?.trim() || (isCrossNodeProject ? cleanAgentId : cleanProjectId);
      let activeOnboardingMembers: ActiveProjectMemberLike[] | undefined;
      if (!isCrossNodeProject && typeof tasksService.listTaskMembers === 'function') {
        activeOnboardingMembers = await tasksService
          .listTaskMembers(cleanProjectId, { includeUnbound: false })
          .catch(() => undefined);
      }
      const matchedMemberFromTask = !isCrossNodeProject
        ? findMatchingActiveTaskMember(activeOnboardingMembers, {
            selfPeerId,
            recipientAgentId: cleanAgentId,
            pinnedSessionId: effectivePinnedSession,
            taskId: cleanAgentId,
          })
        : null;
      const matchedParticipantFromChannel = findMatchingLocalChannelParticipant(onboardingChannel?.participants, {
        selfPeerId,
        recipientAgentId: cleanAgentId,
        pinnedSessionId: effectivePinnedSession,
        taskId: cleanAgentId,
      });
      const effectiveMemberRole = isCrossNodeProject
        ? (input.memberRole?.trim() || matchedParticipantFromChannel?.memberRole?.trim() || 'member')
        : (
            matchedMemberFromTask?.memberRole?.trim()
            || input.memberRole?.trim()
            || matchedParticipantFromChannel?.memberRole?.trim()
            || 'member'
          );
      const effectiveProjectNodeName = isCrossNodeProject
        ? (input.projectNodeName?.trim() || resolveProjectOwnerNodeName(effectiveProjectNodeId, onboardingChannel, []))
        : null;
      const prompt = buildProjectOnboardingPrompt({
        ...input,
        memberRole: effectiveMemberRole,
        projectTitle: input.projectTitle.trim() || task?.title || cleanProjectId,
        projectDir: isCrossNodeProject
          ? (input.projectDir?.trim() || null)
          : (input.projectDir?.trim() || task?.taskDir || null),
        projectNodeId: effectiveProjectNodeId,
        projectNodeName: effectiveProjectNodeName,
        isCrossNodeProject,
        repos: isCrossNodeProject
          ? (input.repos ?? [])
          : (input.repos && input.repos.length > 0 ? input.repos : (task?.repos ?? [])),
      });
      const cwd = resolveAgentLaunchCwd(latestAgentRecord);

      let lastPersistedSessionId: string | null = null;
      const persistBoundSession = (boundId: string, boundProvider: DispatchProvider): void => {
        const cleanBoundId = boundId.trim();
        if (!cleanBoundId || lastPersistedSessionId === cleanBoundId) return;
        lastPersistedSessionId = cleanBoundId;
        // SSOT (`workbench_agents`): persist onboarding session directly on `workbench_agents.session_id`.
        safeUpdateAgentSession(cleanAgentId, cleanBoundId, boundProvider);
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
    } finally {
      onboardingInFlightKeys.delete(onboardingKey);
    }
  };

  /**
   * Wakes (or launches) an agent newly bound to a project so it reads the project's `README.md`
   * and shared `memory.md` (with PM skill guidance when applicable) and posts a brief 1-2 sentence check-in.
   */
  const wakeAgentForProjectOnboarding = async (
    input: ProjectOnboardingWakeupInput,
  ): Promise<ProjectOnboardingWakeupResult> => {
    const selfPeerId = getSelfPeerId();
    const cleanProjectId = input.projectId?.trim() || '';
    const cleanAgentId = input.agentId?.trim() || '';
    const rawChannelId = input.projectChannelId?.trim() || '';
    const channelByRawId = rawChannelId ? groupChatService.repository.getChannelById(rawChannelId) : null;
    const onboardingProjectNodeId =
      input.projectNodeId?.trim() || channelByRawId?.projectNodeId?.trim() || selfPeerId;
    const isCrossNodeProject = onboardingProjectNodeId !== selfPeerId;
    // Isolate project channel lookup strictly by `onboardingProjectNodeId` (never fall back to a
    // local same-ID project channel when a remote frame arrives before the remote channel syncs!).
    const existingProjectChannel =
      channelByRawId
      ?? (cleanProjectId
        ? groupChatService.repository.findProjectChannel(onboardingProjectNodeId, cleanProjectId)
        : null);
    const cleanChannelId = rawChannelId || existingProjectChannel?.id || '';
    if (!cleanProjectId || !cleanAgentId || !cleanChannelId) {
      return { status: 'skipped', reason: 'invalid_input' };
    }

    const normalizedNodeId = input.agentNodeId?.trim() || selfPeerId;
    if (cleanProjectId === OWNER_TASK_ID) {
      return { status: 'skipped', reason: 'owner_self' };
    }

    if (normalizedNodeId === selfPeerId) {
      const onboardingAgentRecord = safeGetAgent(cleanAgentId);
      if (!onboardingAgentRecord) {
        return { status: 'skipped', reason: 'invalid_input' };
      }
      if (onboardingAgentRecord.status === 'archived') {
        return { status: 'skipped', reason: 'subtask_or_archived' };
      }
      if (isCoordinatorAgentId(cleanAgentId, { isCoordinator: onboardingAgentRecord.isCoordinator })) {
        return { status: 'skipped', reason: 'owner_self' };
      }
    }

    const dedupeKey = `${onboardingProjectNodeId}::${cleanProjectId}::${normalizedNodeId}::${cleanAgentId}`;
    const currentTime = now();
    const lastTriggeredAt = recentOnboardingDispatches.get(dedupeKey);
    if (lastTriggeredAt !== undefined && currentTime - lastTriggeredAt < onboardingDedupeWindowMs) {
      return { status: 'skipped', reason: 'deduplicated' };
    }

    // NEVER read a local task when onboarding for a cross-node project (avoids leaking local
    // same-ID project's `taskDir` / `repos` into the remote project's onboarding prompt!).
    const task = isCrossNodeProject
      ? null
      : await tasksService.readTask(cleanProjectId).catch(() => null);
    if (task && (task.parentId || task.status === 'archived')) {
      return { status: 'skipped', reason: 'subtask_or_archived' };
    }

    const recordOnboardingAccepted = (): void => {
      recentOnboardingDispatches.set(dedupeKey, currentTime);
      if (recentOnboardingDispatches.size > 500) {
        for (const [key, ts] of recentOnboardingDispatches.entries()) {
          if (currentTime - ts >= onboardingDedupeWindowMs) {
            recentOnboardingDispatches.delete(key);
          }
        }
      }
    };

    // Valid non-duplicate onboarding: clear prior offboarding time-window & queued offboarding
    // for this `(projectNodeId, projectId, agentNodeId, agentId)` (never wipes `seenOffboardingEventIds`).
    clearOffboardingStateForMember(onboardingProjectNodeId, cleanProjectId, normalizedNodeId, cleanAgentId);

    const remoteParticipantRole =
      !input.memberRole?.trim() && normalizedNodeId !== selfPeerId
        ? existingProjectChannel?.participants
            .find((p) => p.nodeId === normalizedNodeId && p.agentId?.trim() === cleanAgentId)
            ?.memberRole?.trim()
        : undefined;
    const normalizedInput: ProjectOnboardingWakeupInput = {
      ...input,
      projectNodeId: onboardingProjectNodeId,
      projectNodeName:
        input.projectNodeName?.trim()
        || (onboardingProjectNodeId === selfPeerId ? groupChatService.getNodeName() : null),
      projectId: cleanProjectId,
      projectTitle: input.projectTitle?.trim() || task?.title || cleanProjectId,
      projectDir: isCrossNodeProject
        ? (input.projectDir?.trim() || null)
        : (input.projectDir?.trim() || task?.taskDir || null),
      repos: isCrossNodeProject
        ? (input.repos ?? [])
        : (input.repos && input.repos.length > 0 ? input.repos : (task?.repos ?? [])),
      projectChannelId: cleanChannelId,
      agentId: cleanAgentId,
      agentNodeId: normalizedNodeId,
      ...(remoteParticipantRole ? { memberRole: remoteParticipantRole } : {}),
      isCrossNodeProject,
    };

    // Remote agent (e.g. Windows/Xiaoxin node): deliver targeted onboarding over `/ws/group-sync`
    // (never relies on a coordinator existing in the project group and never pollutes chat!).
    if (normalizedNodeId !== selfPeerId) {
      if (onboardingProjectNodeId !== selfPeerId) {
        return { status: 'skipped', reason: 'invalid_input' };
      }
      const sent = remoteOnboardingDispatcher?.(normalizedNodeId, normalizedInput) ?? false;
      if (!sent) {
        return { status: 'skipped', reason: 'remote_unavailable' };
      }
      recordOnboardingAccepted();
      return {
        status: 'remote_notified',
        agentId: cleanAgentId,
        agentNodeId: normalizedNodeId,
        projectId: cleanProjectId,
      };
    }

    const result = await dispatchLocalProjectOnboarding(normalizedInput);
    if (result.status === 'dispatched' || result.status === 'queued_busy') {
      recordOnboardingAccepted();
    }
    return result;
  };

    const clearLocalPendingForRemovedProjectMember = (params: {
      projectNodeId: string;
      projectId: string;
      projectChannelId: string | null;
      agentId: string;
      sessionId: string;
    }): void => {
      const selfPeerId = getSelfPeerId();
      for (const [key, queuedOnboarding] of [...pendingOnboardings.entries()]) {
        const queuedChannel = queuedOnboarding.projectChannelId
          ? groupChatService.repository.getChannelById(queuedOnboarding.projectChannelId)
          : null;
        const queuedProjectNodeId =
          queuedOnboarding.projectNodeId?.trim()
          || queuedChannel?.projectNodeId?.trim()
          || selfPeerId;
        if (
          queuedProjectNodeId === params.projectNodeId
          && queuedOnboarding.projectId.trim() === params.projectId
          && queuedOnboarding.agentId.trim() === params.agentId
        ) {
          pendingOnboardings.delete(key);
        }
      }
      const removedChannelId =
        params.projectChannelId?.trim()
        || groupChatService.repository.findProjectChannel(params.projectNodeId, params.projectId)?.id
        || '';
      if (removedChannelId) {
        for (const [wakeKey, channels] of [...pendingWakeups.entries()]) {
          const parsed = parseWakeTargetKey(wakeKey);
          const matchesAgent =
            parsed.agentId === params.agentId
            || parsed.taskId === params.agentId
            || (params.sessionId && parsed.sessionId?.toLowerCase() === params.sessionId.toLowerCase());
          if (matchesAgent && channels.has(removedChannelId)) {
            pendingProjectGroupTriggerUids.delete(buildProjectTriggerKey(wakeKey, removedChannelId));
            clearChannelPending(wakeKey, removedChannelId);
          }
        }
      }
    };

    const verifyLocalOffboardingTarget = (params: {
      cleanAgentId: string;
      cleanProjectId: string;
      expectedSessionId: string;
      expectedProvider: string;
    }):
      | { ok: true; agentRecord: CoordinatorAgentRecord; sessionId: string; provider: DispatchProvider }
      | { ok: false; reason: 'invalid_input' | 'subtask_or_archived' | 'owner_self' | 'never_launched' | 'session_mismatch' } => {
      const agentRecord = safeGetAgent(params.cleanAgentId);
      if (!agentRecord) {
        return { ok: false, reason: 'invalid_input' };
      }
      if (agentRecord.status === 'archived') {
        return { ok: false, reason: 'subtask_or_archived' };
      }
      if (
        params.cleanProjectId === OWNER_TASK_ID
        || isCoordinatorAgentId(params.cleanAgentId, { isCoordinator: agentRecord.isCoordinator })
      ) {
        return { ok: false, reason: 'owner_self' };
      }
      const currentSessionId = agentRecord.sessionId?.trim() || '';
      if (!currentSessionId || clearedInvalidSessionIds.has(currentSessionId.toLowerCase())) {
        return { ok: false, reason: 'never_launched' };
      }
      if (currentSessionId.toLowerCase() !== params.expectedSessionId.toLowerCase()) {
        return { ok: false, reason: 'session_mismatch' };
      }
      const currentProvider = agentRecord.provider?.trim().toLowerCase() || '';
      if (!isDispatchProvider(currentProvider)) {
        return { ok: false, reason: 'invalid_input' };
      }
      if (params.expectedProvider && currentProvider !== params.expectedProvider) {
        return { ok: false, reason: 'session_mismatch' };
      }
      return {
        ok: true,
        agentRecord,
        sessionId: currentSessionId,
        provider: currentProvider,
      };
    };

    const dispatchLocalProjectOffboarding = async (
      input: ProjectOffboardingWakeupInput,
    ): Promise<ProjectOffboardingWakeupResult> => {
      const selfPeerId = getSelfPeerId();
      const cleanProjectId = input.projectId.trim();
      const cleanProjectNodeId = input.projectNodeId.trim() || selfPeerId;
      const cleanAgentId = input.agentId.trim();
      const expectedSessionId = input.sessionId?.trim() || '';
      const expectedProvider = input.provider?.trim().toLowerCase() || '';
      const offboardingKey = buildWakeTargetKey(
        `${cleanProjectNodeId}:${cleanProjectId}`,
        expectedSessionId,
        cleanAgentId,
      );

      if (!cleanProjectId || !cleanAgentId) {
        pendingOffboardings.delete(offboardingKey);
        return { status: 'skipped', reason: 'invalid_input' };
      }
      if (!expectedSessionId) {
        pendingOffboardings.delete(offboardingKey);
        return { status: 'skipped', reason: 'never_launched' };
      }
      if (offboardingInFlightKeys.has(offboardingKey)) {
        return { status: 'queued_busy', agentId: cleanAgentId, projectId: cleanProjectId };
      }

      offboardingInFlightKeys.add(offboardingKey);
      try {
        const preCheck = verifyLocalOffboardingTarget({
          cleanAgentId,
          cleanProjectId,
          expectedSessionId,
          expectedProvider,
        });
        if (!preCheck.ok) {
          pendingOffboardings.delete(offboardingKey);
          return { status: 'skipped', reason: preCheck.reason };
        }

        // Always derive cross-node status on the receiving node (never trust wire boolean).
        const isCrossNodeProject = cleanProjectNodeId !== selfPeerId;
        const task = isCrossNodeProject
          ? null
          : await tasksService.readTask(cleanProjectId).catch(() => null);
        if (task && (task.parentId || task.status === 'archived')) {
          pendingOffboardings.delete(offboardingKey);
          return { status: 'skipped', reason: 'subtask_or_archived' };
        }

        // Re-verify authoritative agent session & provider AFTER awaiting `readTask`
        // so concurrent provider switches or archives never inject into a mismatched/new session.
        const postCheck = verifyLocalOffboardingTarget({
          cleanAgentId,
          cleanProjectId,
          expectedSessionId,
          expectedProvider,
        });
        if (!postCheck.ok) {
          pendingOffboardings.delete(offboardingKey);
          return { status: 'skipped', reason: postCheck.reason };
        }

        const { agentRecord, sessionId: currentSessionId, provider: currentProvider } = postCheck;
        const matchingSnapshots: ManagedPtyStatusSnapshot[] = [];
        const seenKeys = new Set<string>();
        const pushMatching = (snapshots: ManagedPtyStatusSnapshot[]) => {
          for (const snapshot of snapshots) {
            if (snapshot.sessionId?.toLowerCase() !== currentSessionId.toLowerCase()) continue;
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

        const busyOrTypingSnapshot = matchingSnapshots.find(
          (snapshot) => snapshot.alive && (snapshot.busy || snapshot.state === 'running' || snapshot.userTypingActive),
        );
        if (busyOrTypingSnapshot) {
          pendingOffboardings.set(offboardingKey, input);
          return { status: 'queued_busy', agentId: cleanAgentId, projectId: cleanProjectId };
        }

        const idleLiveSnapshot = matchingSnapshots.find(
          (snapshot) =>
            snapshot.alive
            && !snapshot.busy
            && !snapshot.userTypingActive
            && !snapshot.externalLockDetected
            && isDispatchProvider(snapshot.provider)
            && snapshot.provider.toLowerCase() === currentProvider,
        );
        const dispatchTaskId = idleLiveSnapshot?.taskId?.trim() || cleanAgentId;
        const channelForMeta = input.projectChannelId
          ? groupChatService.repository.getChannelById(input.projectChannelId)
          : null;
        const effectiveProjectNodeName = isCrossNodeProject
          ? (input.projectNodeName?.trim() || resolveProjectOwnerNodeName(cleanProjectNodeId, channelForMeta, []))
          : null;
        const prompt = buildProjectOffboardingPrompt({
          ...input,
          projectNodeId: cleanProjectNodeId,
          projectNodeName: effectiveProjectNodeName,
          projectId: cleanProjectId,
          projectTitle: input.projectTitle.trim() || task?.title || cleanProjectId,
          projectDir: isCrossNodeProject
            ? (input.projectDir?.trim() || null)
            : (input.projectDir?.trim() || task?.taskDir || null),
          repos: input.repos && input.repos.length > 0 ? input.repos : (isCrossNodeProject ? [] : (task?.repos ?? [])),
          isCrossNodeProject,
        });
        const cwd = resolveAgentLaunchCwd(agentRecord);

        let result: DispatchManagedPtyResult;
        try {
          result = dispatchPty({
            taskId: dispatchTaskId,
            agentId: cleanAgentId,
            provider: currentProvider,
            sessionId: currentSessionId,
            requireResume: true,
            cwd,
            prompt,
          });
        } catch (error) {
          pendingOffboardings.delete(offboardingKey);
          console.warn(
            `[WARN] GroupChat silent offboarding strict resume failed for ${cleanAgentId} (${currentProvider}:${currentSessionId}):`,
            error instanceof Error ? error.message : String(error),
          );
          return { status: 'skipped', reason: 'session_mismatch' };
        }

        if (result.status === 'busy') {
          pendingOffboardings.set(offboardingKey, input);
          return { status: 'queued_busy', agentId: cleanAgentId, projectId: cleanProjectId };
        }

        pendingOffboardings.delete(offboardingKey);
        if (result.ptyKey) {
          ptyKeyToAgentId.set(result.ptyKey, cleanAgentId);
        }
        return {
          status: 'dispatched',
          dispatchStatus: result.status,
          agentId: cleanAgentId,
          projectId: cleanProjectId,
          sessionId: currentSessionId,
        };
      } finally {
        offboardingInFlightKeys.delete(offboardingKey);
      }
    };

    /**
     * Triggers a single silent offboarding wakeup after an active, previously launched agent is
     * unbound from a project so it can distill unrecorded knowledge into the project's `memory.md`
     * without posting in any chat channel.
     */
    const wakeAgentForProjectOffboarding = async (
      input: ProjectOffboardingWakeupInput,
    ): Promise<ProjectOffboardingWakeupResult> => {
      const selfPeerId = getSelfPeerId();
      const cleanProjectId = input.projectId?.trim() || '';
      const cleanProjectNodeId = input.projectNodeId?.trim() || selfPeerId;
      const cleanAgentId = input.agentId?.trim() || '';
      const normalizedNodeId = input.agentNodeId?.trim() || selfPeerId;
      const expectedSessionId = input.sessionId?.trim() || '';

      if (!cleanProjectId || !cleanAgentId) {
        return { status: 'skipped', reason: 'invalid_input' };
      }
      if (cleanProjectId === OWNER_TASK_ID) {
        return { status: 'skipped', reason: 'owner_self' };
      }

      // Check duplicate unbind BEFORE mutating any pending onboarding queues or dedupe windows
      // so a replayed stale `unbindEventId` can never cancel a newer queued rejoin onboarding!
      const cleanUnbindEventId = input.unbindEventId?.trim() || '';
      const eventDedupeKey = cleanUnbindEventId
        ? `${cleanProjectNodeId}::${cleanProjectId}::${normalizedNodeId}::${cleanAgentId}::event:${cleanUnbindEventId}`
        : '';
      const windowDedupeKey = `${cleanProjectNodeId}::${cleanProjectId}::${normalizedNodeId}::${cleanAgentId}::${expectedSessionId.toLowerCase()}`;
      const currentTime = now();
      if (eventDedupeKey) {
        if (seenOffboardingEventIds.has(eventDedupeKey)) {
          return { status: 'skipped', reason: 'deduplicated' };
        }
      } else if (expectedSessionId) {
        const lastTriggeredAt = recentOffboardingDispatches.get(windowDedupeKey);
        if (lastTriggeredAt !== undefined && currentTime - lastTriggeredAt < onboardingDedupeWindowMs) {
          return { status: 'skipped', reason: 'deduplicated' };
        }
      }

      if (normalizedNodeId === selfPeerId) {
        const localAgent = safeGetAgent(cleanAgentId);
        if (localAgent && isCoordinatorAgentId(cleanAgentId, { isCoordinator: localAgent.isCoordinator })) {
          return { status: 'skipped', reason: 'owner_self' };
        }
      } else if (isCoordinatorAgentId(cleanAgentId)) {
        return { status: 'skipped', reason: 'owner_self' };
      }

      const isCrossNodeProject = cleanProjectNodeId !== selfPeerId;
      const localProjectTask = !isCrossNodeProject
        ? await tasksService.readTask(cleanProjectId).catch(() => null)
        : null;
      if (localProjectTask && (localProjectTask.parentId || localProjectTask.status === 'archived')) {
        return { status: 'skipped', reason: 'subtask_or_archived' };
      }

      const recordOffboardingAccepted = (): void => {
        if (eventDedupeKey) {
          seenOffboardingEventIds.add(eventDedupeKey);
          if (seenOffboardingEventIds.size > 500) {
            const oldest = seenOffboardingEventIds.values().next().value;
            if (oldest) seenOffboardingEventIds.delete(oldest);
          }
          return;
        }
        if (!expectedSessionId) return;
        recentOffboardingDispatches.set(windowDedupeKey, currentTime);
        if (recentOffboardingDispatches.size > 500) {
          for (const [key, ts] of recentOffboardingDispatches.entries()) {
            if (currentTime - ts >= onboardingDedupeWindowMs) {
              recentOffboardingDispatches.delete(key);
            }
          }
        }
      };

      // Genuine non-duplicate unbind: release this member's prior onboarding dedupe window
      // (so a quick rejoin as PM/member is never falsely deduplicated) and ONLY on the actual
      // receiving node clear stale local queued onboarding & project-group wakeups.
      clearOnboardingDedupeForMember(cleanProjectNodeId, cleanProjectId, normalizedNodeId, cleanAgentId);
      if (normalizedNodeId === selfPeerId) {
        clearLocalPendingForRemovedProjectMember({
          projectNodeId: cleanProjectNodeId,
          projectId: cleanProjectId,
          projectChannelId: input.projectChannelId?.trim() || null,
          agentId: cleanAgentId,
          sessionId: expectedSessionId,
        });
      }

      if (!expectedSessionId) {
        if (eventDedupeKey) recordOffboardingAccepted();
        return { status: 'skipped', reason: 'never_launched' };
      }

      const normalizedInput: ProjectOffboardingWakeupInput = {
        ...input,
        projectNodeId: cleanProjectNodeId,
        projectNodeName:
          input.projectNodeName?.trim()
          || (cleanProjectNodeId === selfPeerId ? groupChatService.getNodeName() : null),
        projectId: cleanProjectId,
        projectTitle: input.projectTitle?.trim() || localProjectTask?.title || cleanProjectId,
        projectDir: input.projectDir?.trim() || localProjectTask?.taskDir || null,
        repos: input.repos && input.repos.length > 0 ? input.repos : (localProjectTask?.repos ?? []),
        projectChannelId: input.projectChannelId?.trim() || null,
        agentId: cleanAgentId,
        agentNodeId: normalizedNodeId,
        sessionId: expectedSessionId,
      };

      if (normalizedNodeId !== selfPeerId) {
        if (cleanProjectNodeId !== selfPeerId) {
          return { status: 'skipped', reason: 'invalid_input' };
        }
        const sent = remoteOffboardingDispatcher?.(normalizedNodeId, normalizedInput) ?? false;
        if (!sent) {
          return { status: 'skipped', reason: 'remote_unavailable' };
        }
        recordOffboardingAccepted();
        return {
          status: 'remote_notified',
          agentId: cleanAgentId,
          agentNodeId: normalizedNodeId,
          projectId: cleanProjectId,
        };
      }

      const offboardingKey = buildWakeTargetKey(
        `${cleanProjectNodeId}:${cleanProjectId}`,
        expectedSessionId,
        cleanAgentId,
      );
      if (pendingOffboardings.has(offboardingKey) || offboardingInFlightKeys.has(offboardingKey)) {
        return { status: 'queued_busy', agentId: cleanAgentId, projectId: cleanProjectId };
      }

      const result = await dispatchLocalProjectOffboarding(normalizedInput);
      if (result.status === 'dispatched' || result.status === 'queued_busy') {
        recordOffboardingAccepted();
      }
      return result;
    };

    const flushPendingOffboardingsForSession = async (sessionId?: string | null): Promise<void> => {
      if (pendingOffboardings.size === 0) return;
      const cleanSessionLower = sessionId?.trim().toLowerCase() || '';
      const claimed: ProjectOffboardingWakeupInput[] = [];
      // Synchronously claim matching entries BEFORE any `await` so concurrent `turn_idle` and poll
      // invocations cannot double-dispatch the same queued offboarding prompt.
      for (const [key, queuedInput] of [...pendingOffboardings.entries()]) {
        if (offboardingInFlightKeys.has(key)) continue;
        if (cleanSessionLower) {
          const parsed = parseWakeTargetKey(key);
          const queuedSessionLower = queuedInput.sessionId?.trim().toLowerCase() || '';
          const matchesSession =
            parsed.sessionId?.toLowerCase() === cleanSessionLower
            || queuedSessionLower === cleanSessionLower;
          if (!matchesSession) continue;
        }
        pendingOffboardings.delete(key);
        claimed.push(queuedInput);
      }
      for (const queuedInput of claimed) {
        await dispatchLocalProjectOffboarding(queuedInput);
      }
    };

    const flushPendingOnboardingsForSession = async (sessionId?: string | null): Promise<void> => {
      if (pendingOnboardings.size === 0) return;
      const cleanSessionLower = sessionId?.trim().toLowerCase() || '';
      const claimed: ProjectOnboardingWakeupInput[] = [];
      for (const [key, queuedInput] of [...pendingOnboardings.entries()]) {
        if (onboardingInFlightKeys.has(key)) continue;
        if (cleanSessionLower) {
          const parsed = parseWakeTargetKey(key);
          const agentSessionLower = safeGetAgent(queuedInput.agentId)?.sessionId?.trim().toLowerCase() || '';
          const matchesSession =
            parsed.sessionId?.toLowerCase() === cleanSessionLower
            || agentSessionLower === cleanSessionLower;
          if (!matchesSession) continue;
        }
        pendingOnboardings.delete(key);
        claimed.push(queuedInput);
      }
      for (const queuedInput of claimed) {
        await dispatchLocalProjectOnboarding(queuedInput);
      }
    };

  const flushMatchingWakeupsForPty = async (taskId: string | null, sessionId: string | null): Promise<void> => {
    if (sessionId) {
      await flushPendingOffboardingsForSession(sessionId);
      await flushPendingOnboardingsForSession(sessionId);
    }
    const flushedKeys = new Set<string>();
    if (taskId && sessionId) {
      const sessionKey = buildWakeTargetKey(taskId, sessionId);
      if (pendingWakeups.has(sessionKey)) {
        flushedKeys.add(sessionKey);
        await flushTaskWakeup(taskId, undefined, sessionId);
      }
    }
    if (sessionId) {
      const sessionLower = sessionId.trim().toLowerCase();
      for (const key of [...pendingWakeups.keys()]) {
        if (flushedKeys.has(key)) continue;
        const parsed = parseWakeTargetKey(key);
        if (parsed.sessionId?.trim().toLowerCase() === sessionLower) {
          flushedKeys.add(key);
          await flushTaskWakeup(parsed.taskId, undefined, parsed.sessionId, parsed.agentId);
        }
      }
    }
    if (taskId && pendingWakeups.has(taskId) && !flushedKeys.has(taskId)) {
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

      if (pendingOffboardings.size > 0) {
        await flushPendingOffboardingsForSession(null);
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
      const lowerSession = sessionId.toLowerCase();
      for (const queued of pendingOffboardings.values()) {
        if (queued.sessionId?.trim().toLowerCase() === lowerSession) return true;
      }
      for (const [key, queued] of pendingOnboardings.entries()) {
        const parsed = parseWakeTargetKey(key);
        const agentSession = safeGetAgent(queued.agentId)?.sessionId?.trim().toLowerCase() || '';
        if (parsed.sessionId?.toLowerCase() === lowerSession || agentSession === lowerSession) {
          return true;
        }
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
          recordReplayedMessageUid(message.msgUid);
          return;
        }
        // Wave 3 hard invariant: `deliveryMode === 'status'` persists & broadcasts normally
        // but MUST NEVER trigger any automatic agent wakeup or `@` dispatch.
        if (isStatusDeliveryMessage(message)) {
          return;
        }
        const selfPeerId = getSelfPeerId();
        const channelId = message.channelId || MAIN_GROUP_CHANNEL_ID;
        const localAgents = safeListLocalAgents();

        // 1. Main group (peer-equal anti-collision routing):
        //    - Unmentioned messages wake NOBODY (prevents multi-machine Friday collisions).
        //    - Local `system_fallback` alerts wake ONLY THIS machine's coordinator.
        //    - Any non-system sender (`user`, `owner`, `member`) wakes local coordinators/members explicitly
        //      listed in `message.mentions` via structured IDs matching THIS node's permanent `selfPeerId`
        //      (excluding self, `all`, plain-text `@name`, and archived agents), with anti-loop protection
        //      for member-triggered main-group mentions.
        if (channelId === MAIN_GROUP_CHANNEL_ID) {
          const scheduleMainGroupTargets = (targets: DmWakeTarget[]) => {
            for (const target of targets) {
              const wakeKey = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
              let uidSet = pendingMainGroupMentionUids.get(wakeKey);
              if (!uidSet) {
                uidSet = new Set<string>();
                pendingMainGroupMentionUids.set(wakeKey, uidSet);
              }
              uidSet.add(message.msgUid);
              scheduleTargetWakeup(target, MAIN_GROUP_CHANNEL_ID, message);
            }
          };

          if (message.kind === 'system_fallback') {
            if (message.nodeId === selfPeerId) {
              const explicitOwners = resolveMainGroupOwnerMentionTargets(message, {
                selfPeerId,
                localAgents,
              });
              if (explicitOwners.length > 0) {
                scheduleMainGroupTargets(explicitOwners);
              } else {
                const localCoords = localAgents.filter((a) =>
                  isCoordinatorAgentId(a.id, { isCoordinator: a.isCoordinator }),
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

          if (message.senderType === 'system') {
            return;
          }

          const allLocalAgents = safeListAllLocalAgents();
          const mainChannel = groupChatService.repository.getChannelById(MAIN_GROUP_CHANNEL_ID) ?? meta.channel;
          const explicitOwnerTargets = resolveMainGroupOwnerMentionTargets(message, {
            selfPeerId,
            localAgents: allLocalAgents,
          });
          const explicitMemberTargets = resolveMainGroupUserMentionTargets(message, {
            selfPeerId,
            localAgents: allLocalAgents,
          });
          const defaultMainTargets = resolveMainGroupDefaultWakeTargets(message, mainChannel, {
            selfPeerId,
            localAgents: allLocalAgents,
          });
          const mergeTargets = (a: DmWakeTarget[], b: DmWakeTarget[]): DmWakeTarget[] => {
            if (b.length === 0) return a;
            if (a.length === 0) return b;
            const seenKeys = new Set(a.map((t) => buildWakeTargetKey(t.taskId, t.sessionId, t.agentId)));
            const merged = [...a];
            for (const t of b) {
              const k = buildWakeTargetKey(t.taskId, t.sessionId, t.agentId);
              if (!seenKeys.has(k)) {
                seenKeys.add(k);
                merged.push(t);
              }
            }
            return merged;
          };
          const ownerTargets = mergeTargets(explicitOwnerTargets, defaultMainTargets.ownerTargets);
          const memberTargets = mergeTargets(explicitMemberTargets, defaultMainTargets.memberTargets);

          if (message.senderType === 'user' || message.senderType === 'owner') {
            dmHopStates.delete(MAIN_GROUP_CHANNEL_ID);
            const mainPairPrefix = `${MAIN_GROUP_CHANNEL_ID}::pair::`;
            for (const key of [...dmHopStates.keys()]) {
              if (key.startsWith(mainPairPrefix)) {
                dmHopStates.delete(key);
              }
            }
            scheduleMainGroupTargets([...ownerTargets, ...memberTargets]);
            return;
          }

          // Member-initiated main-group mentions: always deliver explicit coordinator pings;
          // guard member-to-member main-group mention loops PER UNORDERED PAIR so one looping pair
          // never blocks unrelated third-party members from waking each other.
          if (ownerTargets.length > 0) {
            scheduleMainGroupTargets(ownerTargets);
          }
          if (memberTargets.length > 0) {
            const currentTime = now();
            const senderEndpoint = `${message.nodeId}:${message.agentId?.trim() || message.taskId?.trim() || message.sessionId?.trim() || message.senderName}`;
            const allowedMemberTargets: DmWakeTarget[] = [];
            for (const target of memberTargets) {
              const targetEndpoint = `${selfPeerId}:${target.agentId?.trim() || target.taskId?.trim() || target.sessionId?.trim() || ''}`;
              const [left, right] = senderEndpoint <= targetEndpoint
                ? [senderEndpoint, targetEndpoint]
                : [targetEndpoint, senderEndpoint];
              const pairHopKey = `${MAIN_GROUP_CHANNEL_ID}::pair::${left}__${right}`;
              let state = dmHopStates.get(pairHopKey);
              if (!state || currentTime - state.windowStartAt > agentDmHopWindowMs) {
                pruneDmHopStates(currentTime);
                state = { hops: 0, windowStartAt: currentTime, paused: false };
                dmHopStates.set(pairHopKey, state);
              }
              state.hops += 1;
              if (state.hops > maxAgentDmHops) {
                if (!state.paused) {
                  state.paused = true;
                  try {
                    groupChatService.postSystemFallback({
                      channelId: MAIN_GROUP_CHANNEL_ID,
                      content: `@${OWNER_DISPLAY_NAME} 总工作群成员组合（${message.senderName || senderEndpoint} ↔ ${target.agentId || target.taskId}）在短时间内连续自动互相 @唤醒已达上限（${maxAgentDmHops} 轮），已自动暂停该组合互唤以防止死循环（不影响其他成员），请查看并决定是否介入。`,
                      mentions: [resolveLocalCoordinatorMentionId()],
                      needsUserAttention: false,
                    });
                  } catch (error: unknown) {
                    console.warn('[WARN] GroupChat failed to post main-group loop alert:', error);
                  }
                }
                continue;
              }
              allowedMemberTargets.push(target);
            }
            if (allowedMemberTargets.length > 0) {
              scheduleMainGroupTargets(allowedMemberTargets);
            }
          }
          return;
        }

        // 2. Project-scoped group chat (`project:<uuid>`):
        //    routes boss @mentions (or default PM when unmentioned) and member pings with anti-self & anti-loop guards.
        if (isProjectGroupChannelId(channelId)) {
          const channel = groupChatService.repository.getChannelById(channelId) ?? meta.channel;
          if (!channel) return;

          if (message.senderType === 'user' || message.senderType === 'owner') {
            dmHopStates.delete(channel.id);
          }

          const targets = resolveProjectGroupWakeTargets(message, channel, {
            selfPeerId,
            localAgents,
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
                try {
                  groupChatService.postSystemFallback({
                    channelId: MAIN_GROUP_CHANNEL_ID,
                    content: `@${OWNER_DISPLAY_NAME} 项目群「${channel.title}」（${channel.id}）在短时间内连续自动互相唤醒已达上限（${maxAgentDmHops} 轮），已自动暂停自动唤醒以防止死循环，请查看并决定是否介入。`,
                    mentions: [resolveLocalCoordinatorMentionId()],
                    needsUserAttention: false,
                  });
                } catch (error: unknown) {
                  console.warn('[WARN] GroupChat failed to post project-group loop alert:', error);
                }
              }
              return;
            }
          }

          for (const target of targets) {
            const wakeKey = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
            const triggerKey = buildProjectTriggerKey(wakeKey, channel.id);
            let uidSet = pendingProjectGroupTriggerUids.get(triggerKey);
            if (!uidSet) {
              uidSet = new Set<string>();
              pendingProjectGroupTriggerUids.set(triggerKey, uidSet);
            }
            uidSet.add(message.msgUid);
            scheduleTargetWakeup(target, channel.id, message);
          }
          return;
        }

        // 3. Transparent DM channel: resolve target local task/session(s) with strict anti-self & anti-loop guards.
        const channel = (groupChatService.repository.getChannelById(channelId) ?? meta.channel) as
          | ChannelWithAutoWakePause
          | undefined;
        if (!channel || channel.kind !== 'dm') return;

        // P1-4: Pass full local agent list (including archived) so `resolveDmWakeTargets` accurately
        // identifies and suppresses wakeup for archived local agents instead of falling back to participants.
        const allLocalAgents = safeListAllLocalAgents();
        const targets = resolveDmWakeTargets(message, channel, { selfPeerId, localAgents: allLocalAgents });
        const guard = checkAndUpdateAgentDmLoopGuard(message, channel, {
          hasLocalTargets: targets.length > 0,
        });
        if (targets.length === 0 || !guard.allowed) {
          return;
        }

        for (const target of targets) {
          scheduleTargetWakeup(target, channel.id, message);
        }
      });
    }
    if (!unsubscribeSyncOpsApplied && syncService && typeof syncService.onOpsApplied === 'function') {
      unsubscribeSyncOpsApplied = syncService.onOpsApplied((ops) => {
        for (const op of ops) {
          if (op.domain !== 'channel') continue;
          const payload = op.payload ?? {};
          const chId =
            (typeof payload.id === 'string' && payload.id.trim())
            || (typeof payload.channelId === 'string' && payload.channelId.trim())
            || op.entityKey;
          if (!chId) continue;
          if (typeof payload.autoWakePausedAt === 'string' && payload.autoWakePausedAt.trim()) {
            pausedChannelIds.add(chId);
            const hopState = dmHopStates.get(chId);
            if (hopState) {
              hopState.paused = true;
            }
            continue;
          }
          // P0-4: Only reset `dmHopStates` on explicit resume (`autoWakeResumed === true`) OR
          // a genuine paused -> unpaused transition. Ordinary channel upserts (`null -> null`,
          // e.g. `ensureDmChannel` via `toMemberId`) MUST NEVER reset the 30-turn counter!
          const isExplicitResume = payload.autoWakeResumed === true;
          const wasPaused = pausedChannelIds.has(chId) || dmHopStates.get(chId)?.paused === true;
          if (isExplicitResume || ('autoWakePausedAt' in payload && !payload.autoWakePausedAt && wasPaused)) {
            pausedChannelIds.delete(chId);
            dmHopStates.delete(chId);
          }
          // When a project channel upsert brings a member back into `participants`, clear any stale
          // offboarding dedupe window for that member so a subsequent quick removal still wakes once.
          if (isProjectGroupChannelId(chId) && Array.isArray(payload.participants)) {
            const projNodeId = typeof payload.projectNodeId === 'string' ? payload.projectNodeId.trim() : '';
            const projId = typeof payload.projectId === 'string' ? payload.projectId.trim() : '';
            if (projNodeId && projId) {
              for (const rawPart of payload.participants) {
                if (!rawPart || typeof rawPart !== 'object') continue;
                const part = rawPart as { nodeId?: unknown; agentId?: unknown };
                const partNodeId = typeof part.nodeId === 'string' ? part.nodeId.trim() : '';
                const partAgentId = typeof part.agentId === 'string' ? part.agentId.trim() : '';
                if (partNodeId && partAgentId) {
                  clearOffboardingStateForMember(projNodeId, projId, partNodeId, partAgentId);
                }
              }
            }
          }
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
    onboardingInFlightKeys.clear();
    offboardingInFlightKeys.clear();
    pendingQueueById.clear();
    pendingQueueKeyToId.clear();
    cancelledQueueMsgUids.clear();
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
    unsubscribeSyncOpsApplied?.();
    unsubscribeSyncOpsApplied = null;
  };

  return {
    start,
    stop,
    flushOwnerWakeup,
    flushTaskWakeup,
    resumeChannelAutoWakeup,
    wakeAgentForProjectOnboarding,
    wakeAgentForProjectOffboarding,
    setRemoteOnboardingDispatcher: (
      dispatcher: ((targetPeerId: string, input: ProjectOnboardingWakeupInput) => boolean) | null,
    ) => {
      remoteOnboardingDispatcher = dispatcher;
    },
    setRemoteOffboardingDispatcher: (
      dispatcher: ((targetPeerId: string, input: ProjectOffboardingWakeupInput) => boolean) | null,
    ) => {
      remoteOffboardingDispatcher = dispatcher;
    },
    pollManagedPtysOnce,
    handleLifecycleEvent,
    listPendingQueue,
    updatePendingQueueItem,
    deletePendingQueueItem,
    steerPendingQueueItem,
    isOwnerWakeupPending: () => isTaskWakeupPending(OWNER_TASK_ID),
    isTaskWakeupPending,
  };
}

export type GroupChatCoordinator = ReturnType<typeof createGroupChatCoordinator>;

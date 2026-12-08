import fsSync from 'node:fs';
import path from 'node:path';

import {
  workbenchAgentsDb,
  type WorkbenchAgentsRepository,
} from '@/modules/database/index.js';
import {
  buildAgentParticipantKey,
  buildGroupMemberId,
  buildGroupMentionHandle,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  contentMentionsFullName,
  extractInlineMentions,
  formatOwnerSessionDisplayName,
  isCoordinatorAgentId,
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
  matchLongestFullNameMentions,
  messageMentionsOwner,
  OWNER_DISPLAY_NAME,
  OWNER_PARTICIPANT_KEY,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  parseGroupMemberIdTarget,
  parseParticipantKey,
  resolveProjectChannelRef,
  stripMarkdownCodeForMentions,
  USER_PARTICIPANT_KEY,
  type GroupChatService,
} from '@/modules/group-chat/group-chat.service.js';
import { LOCAL_NODE_ID } from '@/modules/nodes/index.js';
import type { TasksService, WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import {
  broadcastToConnectedClients,
  dispatchManagedPtySession,
  getManagedPtySnapshot,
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

const VALID_DISPATCH_PROVIDERS = new Set<DispatchProvider>(['agy', 'codex', 'claude']);
export const MAX_WAKEUP_MESSAGE_BODY_CHARS = 3_000;
export const MAX_WAKEUP_BATCH_BODY_CHARS = 8_000;
const MIN_WAKEUP_OLDER_MESSAGE_BODY_CHARS = 200;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_WAKEUP_DEBOUNCE_MS = 150;
const DEFAULT_DELIVERY_CONFIRM_DELAY_MS = 2_800;
const DEFAULT_DELIVERY_RETRY_DELAY_MS = 3_000;
const DEFAULT_DELIVERY_INJECTION_POLL_MS = 250;
const DEFAULT_DELIVERY_INJECTION_MAX_WAIT_MS = 25_000;
const DEFAULT_MAX_AGENT_DM_HOPS = 6;
const DEFAULT_AGENT_DM_HOP_WINDOW_MS = 10 * 60 * 1_000;
const MAX_DM_HOP_STATES = 500;
const WAKEUP_FAILURE_BACKOFF_INITIAL_MS = 1_000;
const WAKEUP_FAILURE_BACKOFF_MAX_MS = 60_000;
const DEFAULT_ONBOARDING_DEDUPE_WINDOW_MS = 10_000;
const OWNER_MENTION_ALIASES = new Set(['星期五', '_friday', 'friday']);
const NON_MEMBER_MAIN_GROUP_MENTIONS = new Set([
  '星期五',
  '_friday',
  'friday',
  'user',
  '用户',
  '老板',
  'boss',
  'owner-user',
  'human',
  'all',
  '全体',
  '所有人',
]);
const WAKE_TARGET_SEP = '::';
const WAKE_AGENT_PREFIX = 'agent:';

export type DmWakeTarget = {
  taskId: string;
  sessionId?: string;
  agentId?: string;
};

export type ProjectOnboardingWakeupInput = {
  projectId: string;
  projectTitle: string;
  projectDir?: string | null;
  repos?: string[];
  projectChannelId: string;
  agentId: string;
  agentNodeId?: string;
  memberRole?: string;
};

export type ProjectOnboardingWakeupResult =
  | {
    status: 'skipped';
    reason: 'owner_self' | 'subtask_or_archived' | 'deduplicated' | 'invalid_input';
  }
  | { status: 'queued_busy'; agentId: string; projectId: string }
  | {
    status: 'dispatched';
    dispatchStatus: 'reused' | 'created';
    agentId: string;
    projectId: string;
    sessionId?: string;
  }
  | { status: 'remote_notified'; agentId: string; agentNodeId: string; projectId: string };

export type GroupChatCoordinatorDependencies = {
  workbenchRoot: string;
  groupChatService: GroupChatService;
  tasksService: Pick<TasksService, 'readTask' | 'bindSession'> & Partial<Pick<TasksService, 'listTaskMembers'>>;
  agentsRepository?: Pick<WorkbenchAgentsRepository, 'getAgent' | 'updateAgent'> & Partial<Pick<WorkbenchAgentsRepository, 'listAgents'>>;
  broadcastAgentsUpdated?: (agentId: string) => void;
  resolveProviderSessionId?: (sessionId: string, provider: string) => string | null | undefined;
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

type PendingDeliveryConfirmation = {
  id: number;
  confirmKey: string;
  wakeKey: string;
  taskId: string;
  channelId: string;
  provider: DispatchProvider;
  sessionId: string | null;
  ptyKey: string | null;
  cwd: string;
  prompt: string;
  dispatchStatus: 'reused' | 'created';
  dispatchedAt: number;
  baselineMessageId: number;
  baselineAgyLastModifiedMs: number | null;
  baselineClaudeStatusUpdatedAt: number | null;
  onSessionBound?: (sessionId: string) => void;
  stage: 'awaiting_injection' | 'awaiting_confirm' | 'awaiting_retry' | 'done';
  injectionWaitStartedAt: number;
  turnIdleObserved: boolean;
  repliedObserved: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

type DeliveryCheckOutcome =
  | { status: 'pending_injection' }
  | { status: 'confirmed'; reason: 'turn_idle' | 'replied' | 'pty_busy' | 'agy_activity' | 'claude_activity' }
  | { status: 'aborted'; reason: 'pty_exited' | 'user_typing' | 'external_locked' }
  | { status: 'unconfirmed'; snapshot: ManagedPtyStatusSnapshot };

function isDispatchProvider(value: string | null | undefined): value is DispatchProvider {
  return typeof value === 'string' && VALID_DISPATCH_PROVIDERS.has(value as DispatchProvider);
}

function buildWakeTargetKey(taskId: string, sessionId?: string | null, agentId?: string | null): string {
  const cleanSession = sessionId?.trim();
  if (cleanSession) {
    return `${taskId}${WAKE_TARGET_SEP}${cleanSession}`;
  }
  const cleanAgent = agentId?.trim();
  if (cleanAgent) {
    return `${taskId}${WAKE_TARGET_SEP}${WAKE_AGENT_PREFIX}${cleanAgent}`;
  }
  return taskId;
}

function parseWakeTargetKey(wakeKey: string): DmWakeTarget {
  const idx = wakeKey.indexOf(WAKE_TARGET_SEP);
  if (idx <= 0) return { taskId: wakeKey };
  const taskId = wakeKey.slice(0, idx);
  const rest = wakeKey.slice(idx + WAKE_TARGET_SEP.length);
  if (rest.startsWith(WAKE_AGENT_PREFIX)) {
    return {
      taskId,
      agentId: rest.slice(WAKE_AGENT_PREFIX.length) || undefined,
    };
  }
  return {
    taskId,
    sessionId: rest || undefined,
  };
}

/** Returns true when an incoming main-group message should wake the pinned coordinator (`_friday`). */
export function shouldWakeGroupOwner(message: GroupMessageRecord): boolean {
  if (message.channelId && message.channelId !== MAIN_GROUP_CHANNEL_ID) return false;
  if (message.senderType === 'owner') return false;
  if (message.senderType === 'member' || message.senderType === 'system') return true;
  if (message.senderType === 'user') {
    return messageMentionsOwner(message);
  }
  return false;
}

function normalizeMentionToken(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

function matchesOwnerSessionLabel(sessionLabel: string, lowerToken: string): boolean {
  const labelLower = sessionLabel.trim().toLowerCase();
  if (!labelLower) return false;
  if (labelLower === lowerToken) return true;
  if (
    lowerToken === `星期五-${labelLower}`
    || lowerToken === `friday-${labelLower}`
    || lowerToken === `_friday-${labelLower}`
  ) {
    return true;
  }
  const strippedLabel = labelLower.replace(/^(?:星期五|_friday|friday)-/, '');
  if (strippedLabel && strippedLabel !== labelLower) {
    if (
      lowerToken === `星期五-${strippedLabel}`
      || lowerToken === `friday-${strippedLabel}`
      || lowerToken === `_friday-${strippedLabel}`
    ) {
      return true;
    }
  }
  return false;
}

function parseAgentMentionToken(token: string): { nodeId: string; agentId: string } | null {
  const clean = token.trim().toLowerCase();
  if (!clean.includes(':')) return null;
  const parts = clean.split(':').map((p) => p.trim());
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  if (parts[0] === 'agent') {
    return { nodeId: parts[1], agentId: parts[2] };
  }
  if (parts[1] === 'agent') {
    return { nodeId: parts[0], agentId: parts[2] };
  }
  return null;
}

/**
 * Symmetric cross-node equivalence between two participant/mention node IDs:
 * - Exact case-insensitive equality (`a === b`);
 * - `'local'` <-> `'hub'` equivalence;
 * - `'local'` <-> `assignedNodeIdOnHub` equivalence.
 */
export function isSameParticipantNode(
  nodeA?: string | null,
  nodeB?: string | null,
  assignedNodeIdOnHub?: string | null,
): boolean {
  const a = (nodeA?.trim() || LOCAL_NODE_ID).toLowerCase();
  const b = (nodeB?.trim() || LOCAL_NODE_ID).toLowerCase();
  if (a === b) return true;
  if ((a === LOCAL_NODE_ID && b === 'hub') || (b === LOCAL_NODE_ID && a === 'hub')) {
    return true;
  }
  const assigned = assignedNodeIdOnHub?.trim().toLowerCase() || '';
  if (assigned && ((a === LOCAL_NODE_ID && b === assigned) || (b === LOCAL_NODE_ID && a === assigned))) {
    return true;
  }
  return false;
}

function participantMatchesFullNameInContent(
  participant: GroupChannelParticipant,
  rawContent?: string | null,
  knownMemberNames?: ReadonlyArray<string | null | undefined>,
): string | null {
  const sanitizedContent = stripMarkdownCodeForMentions(rawContent);
  if (!sanitizedContent || !sanitizedContent.includes('@')) return null;
  const names = [participant.label, participant.sessionLabel];
  for (const name of names) {
    const clean = name?.trim();
    if (clean && contentMentionsFullName(sanitizedContent, clean, knownMemberNames)) {
      return clean;
    }
  }
  return null;
}

function participantMatchesMention(
  participant: GroupChannelParticipant,
  mentionTokens: Set<string>,
  rawContent?: string | null,
  assignedNodeIdOnHub?: string | null,
  knownMemberNames?: ReadonlyArray<string | null | undefined>,
): boolean {
  if (participantMatchesFullNameInContent(participant, rawContent, knownMemberNames)) {
    return true;
  }
  if (mentionTokens.size === 0) return false;
  if (participant.agentId && mentionTokens.has(participant.agentId.trim().toLowerCase())) {
    return true;
  }
  if (participant.sessionId && mentionTokens.has(participant.sessionId.toLowerCase())) {
    return true;
  }
  if (participant.sessionLabel && mentionTokens.has(participant.sessionLabel.trim().toLowerCase())) {
    return true;
  }
  if (participant.taskId && mentionTokens.has(participant.taskId.toLowerCase())) {
    return true;
  }
  if (participant.label && mentionTokens.has(participant.label.trim().toLowerCase())) {
    return true;
  }
  for (const token of mentionTokens) {
    if (token.includes(':')) {
      const parsedAgent = parseAgentMentionToken(token);
      if (parsedAgent) {
        if (
          isSameParticipantNode(participant.nodeId, parsedAgent.nodeId, assignedNodeIdOnHub)
          && participant.agentId?.trim().toLowerCase() === parsedAgent.agentId
        ) {
          return true;
        }
        continue;
      }
      if (token.startsWith('session:') || token.startsWith('task:')) {
        const parsedKey = parseParticipantKey(token);
        if (
          parsedKey
          && parsedKey.taskId
          && participant.taskId
          && isSameParticipantNode(participant.nodeId, parsedKey.nodeId, assignedNodeIdOnHub)
          && parsedKey.taskId.toLowerCase() === participant.taskId.toLowerCase()
          && (!parsedKey.sessionId || parsedKey.sessionId.toLowerCase() === participant.sessionId?.toLowerCase())
        ) {
          return true;
        }
        continue;
      }
      const parsed = parseGroupMemberIdTarget(token);
      if (
        parsed
        && participant.taskId
        && isSameParticipantNode(participant.nodeId, parsed.nodeId, assignedNodeIdOnHub)
        && parsed.taskId.toLowerCase() === participant.taskId.toLowerCase()
        && (!parsed.sessionId || parsed.sessionId.toLowerCase() === participant.sessionId?.toLowerCase())
      ) {
        return true;
      }
    }
    if (participant.taskId === OWNER_TASK_ID && participant.sessionLabel && matchesOwnerSessionLabel(participant.sessionLabel, token)) {
      return true;
    }
  }
  if (participant.kind === 'owner' || participant.taskId === OWNER_TASK_ID) {
    for (const alias of OWNER_MENTION_ALIASES) {
      if (mentionTokens.has(alias)) return true;
    }
  }
  return false;
}

/**
 * Resolves the local wake target(s) (`{ taskId, sessionId? }`) for a newly persisted DM message.
 * Strictly forbids self-wakeup (allowing parallel sessions under the same task to DM each other),
 * pins exact `sessionId` for session-level participants, and respects cross-node ownership.
 */
export function resolveDmWakeTargets(options: {
  message: GroupMessageRecord;
  channel: GroupChannelRecord;
  origin: 'local' | 'upstream' | 'downstream';
  assignedNodeIdOnHub: string | null;
  targetNodeId?: string;
  targetSessionId?: string;
}): DmWakeTarget[] {
  const { message, channel, origin, assignedNodeIdOnHub, targetNodeId, targetSessionId } = options;
  if (channel.kind !== 'dm') return [];
  if (message.senderType === 'system') return [];

  let localNodeIdInChannel: string;
  if (origin === 'downstream') {
    const effectiveTarget = targetNodeId?.trim() || assignedNodeIdOnHub?.trim() || '';
    if (!effectiveTarget) return [];
    localNodeIdInChannel = effectiveTarget;
  } else {
    const channelUsesAssignedId = Boolean(
      assignedNodeIdOnHub && channel.participants.some((p) => p.nodeId === assignedNodeIdOnHub),
    );
    localNodeIdInChannel = channelUsesAssignedId && assignedNodeIdOnHub
      ? assignedNodeIdOnHub
      : LOCAL_NODE_ID;
  }

  const senderKeys = new Set<string>();
  if (message.senderType === 'user') {
    senderKeys.add(USER_PARTICIPANT_KEY);
  } else if (message.senderType === 'owner') {
    senderKeys.add(OWNER_PARTICIPANT_KEY);
    if (message.sessionId) {
      senderKeys.add(buildSessionParticipantKey(LOCAL_NODE_ID, OWNER_TASK_ID, message.sessionId));
    }
  } else if (message.taskId) {
    const senderNodeInChannel = origin === 'local'
      ? localNodeIdInChannel
      : (message.nodeId || LOCAL_NODE_ID);
    if (message.sessionId) {
      senderKeys.add(buildSessionParticipantKey(senderNodeInChannel, message.taskId, message.sessionId));
    } else {
      senderKeys.add(buildTaskParticipantKey(senderNodeInChannel, message.taskId));
    }
    senderKeys.add(buildAgentParticipantKey(senderNodeInChannel, message.taskId));
  }

  const allAgentParticipants = channel.participants.filter(
    (participant): participant is GroupChannelParticipant & { taskId: string } =>
      participant.kind !== 'user' && typeof participant.taskId === 'string' && participant.taskId.trim().length > 0,
  );

  // When a user interjects in a two-agent DM and explicitly @mentions one participant,
  // wake only the mentioned participant(s); otherwise wake all local agent participants.
  let allowedKeys: Set<string> | null = null;
  if (message.senderType === 'user' && allAgentParticipants.length >= 2) {
    const sanitizedContent = stripMarkdownCodeForMentions(message.content);
    const consumedInlinePrefixes = new Set<string>();
    for (const participant of allAgentParticipants) {
      const matchedFullName = participantMatchesFullNameInContent(participant, sanitizedContent);
      if (matchedFullName && /\s/.test(matchedFullName)) {
        const firstWord = matchedFullName.split(/\s+/)[0]?.trim().toLowerCase();
        if (firstWord) consumedInlinePrefixes.add(firstWord);
      }
    }
    const mentionTokens = new Set<string>();
    for (const token of message.mentions) {
      const normalized = normalizeMentionToken(token);
      if (normalized) mentionTokens.add(normalized);
    }
    for (const token of extractInlineMentions(sanitizedContent)) {
      const normalized = normalizeMentionToken(token);
      if (normalized && !consumedInlinePrefixes.has(normalized)) {
        mentionTokens.add(normalized);
      }
    }
    const explicitlyMentioned = allAgentParticipants.filter((p) =>
      participantMatchesMention(p, mentionTokens, sanitizedContent, assignedNodeIdOnHub),
    );
    if (explicitlyMentioned.length > 0) {
      allowedKeys = new Set(explicitlyMentioned.map((p) => p.key));
    }
  }

  const targets: DmWakeTarget[] = [];
  const seen = new Set<string>();
  const pinnedDownstreamSession = origin === 'downstream' ? targetSessionId?.trim() || undefined : undefined;

  for (const participant of allAgentParticipants) {
    if (participant.nodeId !== localNodeIdInChannel) continue;
    if (senderKeys.has(participant.key)) continue;

    const participantAgentId = participant.agentId?.trim() || undefined;
    const participantSessionId = participant.sessionId?.trim()
      || (participant.kind === 'session' ? pinnedDownstreamSession : undefined);

    if (origin === 'local' && message.taskId && participant.taskId === message.taskId) {
      // For session-level or agent-scoped participants under the same task, ONLY exclude the exact
      // sender sessionId so sibling parallel sessions / distinct project members can DM cleanly.
      if (participantSessionId) {
        if (!message.sessionId || message.sessionId === participantSessionId) continue;
      } else if (!participantAgentId) {
        continue;
      }
    }

    if (allowedKeys && !allowedKeys.has(participant.key)) continue;

    const dedupeKey = buildWakeTargetKey(participant.taskId, participantSessionId, participantAgentId);
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      targets.push({
        taskId: participant.taskId,
        ...(participantSessionId ? { sessionId: participantSessionId } : {}),
        ...(participantAgentId ? { agentId: participantAgentId } : {}),
      });
    }
  }

  return targets;
}

/** Returns true when `(taskId, sessionId, agentId)` still belongs to a project group channel's active participants. */
function isTargetStillInProjectChannel(
  channel: GroupChannelRecord,
  taskId: string,
  sessionId?: string,
  agentId?: string,
): boolean {
  const cleanSession = sessionId?.trim().toLowerCase() || '';
  const cleanAgent = agentId?.trim() || '';
  return channel.participants.some((participant) => {
    if (participant.kind === 'user') return false;
    if (cleanAgent && participant.agentId?.trim() === cleanAgent) {
      return true;
    }
    if (cleanSession) {
      if (participant.sessionId?.trim().toLowerCase() === cleanSession) {
        return true;
      }
      return !cleanAgent && !participant.sessionId && participant.taskId === taskId;
    }
    if (cleanAgent) {
      return false;
    }
    return participant.taskId === taskId;
  });
}

/**
 * Resolves local wake target(s) for a project-scoped group chat (`project:<nodeId>:<taskId>`):
 * - When explicit `@`mentions match one or more project members, wakes ONLY those matched members;
 * - When the boss (`user`) or a worker (`member`) posts without `@`mentioning anyone specific,
 *   defaults to waking the project's `pm` (falling back to any `_friday`/owner participant in the channel);
 * - Strictly forbids self-wakeup and keeps unmentioned PM/owner replies silent to prevent loops.
 */
export function resolveProjectGroupWakeTargets(options: {
  message: GroupMessageRecord;
  channel: GroupChannelRecord;
  origin: 'local' | 'upstream' | 'downstream';
  assignedNodeIdOnHub: string | null;
  targetNodeId?: string;
  resolveAgentSessionId?: (agentId: string) => string | null | undefined;
  hasLocalAgent?: (agentId: string) => boolean;
}): DmWakeTarget[] {
  const { message, channel, origin, assignedNodeIdOnHub, targetNodeId, resolveAgentSessionId, hasLocalAgent } = options;
  if (!isProjectGroupChannelId(channel.id)) return [];
  if (message.senderType === 'system') return [];

  const normalizedTargetNodeId = targetNodeId?.trim() || '';
  const normalizedAssignedNodeId = assignedNodeIdOnHub?.trim() || '';
  const allowedNodeIds = new Set<string>();
  if (origin === 'downstream') {
    if (normalizedTargetNodeId) {
      allowedNodeIds.add(normalizedTargetNodeId);
    }
    if (normalizedAssignedNodeId) {
      allowedNodeIds.add(normalizedAssignedNodeId);
    }
    // When the channel is already in Node-local perspective (`targetNodeId === 'local'`,
    // local/hub projectNodeId, or Hub members already rewritten to `'hub'`), `'local'` belongs to this node.
    const channelIsNodeLocalPerspective =
      normalizedTargetNodeId === LOCAL_NODE_ID
      || channel.projectNodeId === LOCAL_NODE_ID
      || channel.projectNodeId === 'hub'
      || channel.participants.some((p) => p.kind !== 'user' && p.nodeId === 'hub');
    if (channelIsNodeLocalPerspective) {
      allowedNodeIds.add(LOCAL_NODE_ID);
    }
  } else {
    allowedNodeIds.add(LOCAL_NODE_ID);
    if (normalizedAssignedNodeId) {
      allowedNodeIds.add(normalizedAssignedNodeId);
    }
  }
  if (allowedNodeIds.size === 0 && !hasLocalAgent) return [];

  const allAgentParticipants = channel.participants.filter(
    (participant): participant is GroupChannelParticipant & { taskId: string } =>
      participant.kind !== 'user' && typeof participant.taskId === 'string' && participant.taskId.trim().length > 0,
  );
  if (allAgentParticipants.length === 0) return [];

  const isSenderParticipant = (participant: GroupChannelParticipant & { taskId: string }): boolean => {
    if (message.senderType === 'user') return false;
    if (message.sessionId && participant.sessionId) {
      return participant.sessionId.toLowerCase() === message.sessionId.toLowerCase();
    }
    // A sessioned message cannot belong to a different, sessionless agent sharing the same project `taskId`.
    if (message.sessionId && !participant.sessionId && participant.agentId) {
      return false;
    }
    if (message.taskId && participant.taskId === message.taskId && !participant.sessionId) {
      return !message.sessionId;
    }
    if (message.senderType === 'owner' && participant.taskId === OWNER_TASK_ID && !message.sessionId) {
      return true;
    }
    return false;
  };

  const sanitizedContent = stripMarkdownCodeForMentions(message.content);
  const allKnownParticipantNames = channel.participants.flatMap((participant) => [
    participant.label,
    participant.sessionLabel,
  ]);
  const consumedInlinePrefixes = new Set<string>();
  for (const participant of allAgentParticipants) {
    const matchedFullName = participantMatchesFullNameInContent(
      participant,
      sanitizedContent,
      allKnownParticipantNames,
    );
    if (matchedFullName && /\s/.test(matchedFullName)) {
      const firstWord = matchedFullName.split(/\s+/)[0]?.trim().toLowerCase();
      if (firstWord) consumedInlinePrefixes.add(firstWord);
    }
  }

  const mentionTokens = new Set<string>();
  for (const token of message.mentions) {
    const normalized = normalizeMentionToken(token);
    if (normalized) mentionTokens.add(normalized);
  }
  for (const token of extractInlineMentions(sanitizedContent)) {
    const normalized = normalizeMentionToken(token);
    if (normalized && !consumedInlinePrefixes.has(normalized)) {
      mentionTokens.add(normalized);
    }
  }

  const hasAnyMentionSignal = mentionTokens.size > 0 || consumedInlinePrefixes.size > 0;
  let selectedParticipants: Array<GroupChannelParticipant & { taskId: string }> = [];
  if (hasAnyMentionSignal) {
    selectedParticipants = allAgentParticipants.filter(
      (participant) =>
        !isSenderParticipant(participant)
        && participantMatchesMention(
          participant,
          mentionTokens,
          sanitizedContent,
          assignedNodeIdOnHub,
          allKnownParticipantNames,
        ),
    );
  }

  if (selectedParticipants.length === 0) {
    // If the message explicitly mentioned someone (e.g. a remote member not on this node or unknown),
    // still fall back to PM ONLY when no mention tokens were present at all (avoid waking PM when boss @'d a remote dev).
    if (hasAnyMentionSignal) {
      return [];
    }
    const senderIsPm = allAgentParticipants.some(
      (participant) => isSenderParticipant(participant) && participant.memberRole?.toLowerCase() === 'pm',
    );
    if (message.senderType === 'owner' || senderIsPm) {
      return [];
    }
    const pmParticipants = allAgentParticipants.filter(
      (participant) => !isSenderParticipant(participant) && participant.memberRole?.toLowerCase() === 'pm',
    );
    if (pmParticipants.length > 0) {
      selectedParticipants = pmParticipants;
    } else {
      const ownerFallback = allAgentParticipants.filter(
        (participant) => !isSenderParticipant(participant) && isOwnerParticipant(participant),
      );
      selectedParticipants = ownerFallback;
    }
  }

  const isParticipantOwnedLocally = (participant: GroupChannelParticipant & { taskId: string }): boolean => {
    const pNodeId = participant.nodeId?.trim() || '';
    const agentId = participant.agentId?.trim() || '';
    // Insurance #1: explicit nodeId match (supporting `LOCAL_NODE_ID` <-> `assignedNodeIdOnHub` equivalence).
    if (pNodeId && allowedNodeIds.has(pNodeId)) {
      return true;
    }
    // Insurance #2: local `workbench_agents` table confirmation (heals legacy/cold-start dirty remote nodeIds
    // while strictly refusing to hijack explicit `'hub'` members or remote agents absent from this node).
    if (agentId && hasLocalAgent && pNodeId !== 'hub' && hasLocalAgent(agentId)) {
      return true;
    }
    return false;
  };

  const targets: DmWakeTarget[] = [];
  const seen = new Set<string>();
  for (const participant of selectedParticipants) {
    if (!isParticipantOwnedLocally(participant)) continue;
    const agentId = participant.agentId?.trim() || undefined;
    const participantSession = participant.sessionId?.trim() || undefined;
    const latestAgentSession = !participantSession && agentId
      ? resolveAgentSessionId?.(agentId)?.trim() || undefined
      : undefined;
    const sessionId =
      (participant.kind === 'session' ? participantSession : participantSession)
      || latestAgentSession;
    const dedupeKey = buildWakeTargetKey(participant.taskId, sessionId, agentId);
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      targets.push({
        taskId: participant.taskId,
        ...(sessionId ? { sessionId } : {}),
        ...(agentId ? { agentId } : {}),
      });
    }
  }

  return targets;
}

/**
 * Resolves local wake targets when the human operator (`senderType === 'user'`) explicitly
 * `@`mentions one or more members inside the Main Group (`channelId === 'group'`).
 *
 * Strictly returns `[]` for non-user senders (`member` / `owner` / `system`) so ordinary
 * agents posting in the Main Group can NEVER auto-wake other ordinary members.
 *
 * Matches `memberId` (`<nodeId>:<taskId>:<sessionId>`), canonical keys
 * (`session:<nodeId>:<taskId>:<sessionId>` / `task:<nodeId>:<taskId>`), `sessionId`,
 * `taskId`, `@handle`, `sessionLabel`, and `taskTitle`.
 */
export async function resolveMainGroupUserMentionTargets(options: {
  message: GroupMessageRecord;
  origin: 'local' | 'upstream' | 'downstream';
  assignedNodeIdOnHub: string | null;
  listLocalMembers: GroupChatService['listLocalMembers'];
  listLocalAgents?: () => Array<Pick<CoordinatorAgentRecord, 'id' | 'name' | 'role' | 'sessionId'>>;
}): Promise<DmWakeTarget[]> {
  const { message, origin, assignedNodeIdOnHub, listLocalMembers, listLocalAgents } = options;
  if ((message.channelId || MAIN_GROUP_CHANNEL_ID) !== MAIN_GROUP_CHANNEL_ID) return [];
  if (message.senderType !== 'user') return [];
  // Upstream messages from remote nodes never represent Hub user pings, and on Hub local user pings have origin='local'.
  if (origin === 'upstream') return [];

  const sanitizedContent = stripMarkdownCodeForMentions(message.content);
  const explicitTokens: string[] = [];
  const inlineTokens: string[] = [];
  const seenExplicit = new Set<string>();
  const seenInline = new Set<string>();
  for (const raw of message.mentions) {
    const cleaned = raw.trim().replace(/^@+/, '');
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (NON_MEMBER_MAIN_GROUP_MENTIONS.has(lower) || seenExplicit.has(lower)) continue;
    seenExplicit.add(lower);
    explicitTokens.push(cleaned);
  }
  for (const raw of extractInlineMentions(sanitizedContent)) {
    const cleaned = raw.trim().replace(/^@+/, '');
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (NON_MEMBER_MAIN_GROUP_MENTIONS.has(lower) || seenExplicit.has(lower) || seenInline.has(lower)) continue;
    seenInline.add(lower);
    inlineTokens.push(cleaned);
  }
  if (explicitTokens.length === 0 && inlineTokens.length === 0 && !sanitizedContent.includes('@')) return [];

  // Determine which nodeId namespace belongs to THIS machine for explicit node-qualified mentions.
  // - On Hub/standalone (`origin === 'local'`): owns `'local'`.
  // - On a paired remote Node receiving Hub's downstream user ping (`origin === 'downstream'`): owns `assignedNodeIdOnHub`.
  const ownedNodeId = origin === 'downstream'
    ? (assignedNodeIdOnHub?.trim() || '')
    : LOCAL_NODE_ID;
  if (!ownedNodeId) return [];
  const ownedNodeLower = ownedNodeId.toLowerCase();

  let localSnapshot: Awaited<ReturnType<GroupChatService['listLocalMembers']>> | null = null;
  const ensureLocalSnapshot = async () => {
    if (!localSnapshot) {
      localSnapshot = await listLocalMembers({ includeDone: false });
    }
    return localSnapshot;
  };
  let cachedLocalAgents: Array<Pick<CoordinatorAgentRecord, 'id' | 'name' | 'role' | 'sessionId'>> | null = null;
  const ensureLocalAgents = () => {
    if (!cachedLocalAgents) {
      try {
        cachedLocalAgents = listLocalAgents ? listLocalAgents() : [];
      } catch {
        cachedLocalAgents = [];
      }
    }
    return cachedLocalAgents;
  };

  const sessionTargets: DmWakeTarget[] = [];
  const agentTargets: DmWakeTarget[] = [];
  const taskTargets: DmWakeTarget[] = [];
  const seenSessionKeys = new Set<string>();
  const seenAgentIds = new Set<string>();
  const seenTaskIds = new Set<string>();

  const addTarget = (target: DmWakeTarget) => {
    if (!target.taskId) return;
    // Generic task-level `_friday` is handled by `shouldWakeGroupOwner`; here we only emit
    // explicit session-level `_friday` targets (e.g. `local:_friday:<sid>` or `@星期五-high`).
    if (target.taskId === OWNER_TASK_ID && !target.sessionId) return;
    if (target.sessionId) {
      const key = buildWakeTargetKey(target.taskId, target.sessionId).toLowerCase();
      if (!seenSessionKeys.has(key)) {
        seenSessionKeys.add(key);
        sessionTargets.push(target);
      }
    } else if (target.agentId) {
      const key = target.agentId.trim().toLowerCase();
      if (key && !seenAgentIds.has(key)) {
        seenAgentIds.add(key);
        agentTargets.push({ taskId: target.taskId, agentId: target.agentId });
      }
    } else {
      const key = target.taskId.toLowerCase();
      if (!seenTaskIds.has(key)) {
        seenTaskIds.add(key);
        taskTargets.push({ taskId: target.taskId });
      }
    }
  };

  const resolveTargetForLocalAgent = async (
    agent: Pick<CoordinatorAgentRecord, 'id' | 'name' | 'role' | 'sessionId'>,
  ): Promise<DmWakeTarget | null> => {
    const isCoord = isCoordinatorAgentId(agent.id, { role: agent.role, nodeId: LOCAL_NODE_ID });
    const sessionId = agent.sessionId?.trim() || undefined;
    if (isCoord) {
      if (origin !== 'local' || !sessionId) return null;
      return { taskId: OWNER_TASK_ID, sessionId };
    }
    if (sessionId) {
      const snapshot = await ensureLocalSnapshot();
      const matchedMember = snapshot.members.find(
        (m) => m.sessionId?.trim().toLowerCase() === sessionId.toLowerCase(),
      );
      if (matchedMember) {
        return { taskId: matchedMember.taskId, sessionId: matchedMember.sessionId ?? sessionId, agentId: agent.id };
      }
    }
    return { taskId: agent.id, ...(sessionId ? { sessionId } : {}), agentId: agent.id };
  };

  const consumedInlinePrefixes = new Set<string>();
  const recordConsumedPrefix = (matchedName: string) => {
    if (/\s/.test(matchedName)) {
      const firstWord = matchedName.split(/\s+/)[0]?.trim().toLowerCase();
      if (firstWord) consumedInlinePrefixes.add(firstWord);
    }
  };

  // 0. Full-name body matching (handles spaced display names like `@Win 验收 2 号` / `@工程 1 号` / `@星期五 · high`
  //    outside Markdown code blocks, respecting CJK & ASCII word boundaries).
  if (sanitizedContent.includes('@')) {
    const snapshot = await ensureLocalSnapshot();
    const localAgents = ensureLocalAgents();
    const allMainGroupNames: string[] = [];
    for (const member of snapshot.members) {
      if (member.taskId === OWNER_TASK_ID) {
        if (origin === 'local' && member.sessionId && member.sessionLabel?.trim()) {
          allMainGroupNames.push(member.sessionLabel.trim());
          allMainGroupNames.push(formatOwnerSessionDisplayName(member.sessionLabel));
        }
        continue;
      }
      if (member.sessionLabel?.trim()) allMainGroupNames.push(member.sessionLabel.trim());
      if (member.taskTitle?.trim()) allMainGroupNames.push(member.taskTitle.trim());
    }
    for (const unassigned of snapshot.unassignedTasks) {
      if (unassigned.taskId !== OWNER_TASK_ID && unassigned.taskTitle?.trim()) {
        allMainGroupNames.push(unassigned.taskTitle.trim());
      }
    }
    for (const agent of localAgents) {
      if (agent.name?.trim()) allMainGroupNames.push(agent.name.trim());
    }
    const matchedNames = matchLongestFullNameMentions(sanitizedContent, allMainGroupNames);

    for (const member of snapshot.members) {
      if (member.taskId === OWNER_TASK_ID) {
        if (origin !== 'local' || !member.sessionId) continue;
        const ownerCandidates = [
          member.sessionLabel ? formatOwnerSessionDisplayName(member.sessionLabel) : '',
          member.sessionLabel?.trim() || '',
        ].filter(Boolean);
        for (const candidate of ownerCandidates) {
          if (matchedNames.has(candidate.toLowerCase())) {
            addTarget({ taskId: OWNER_TASK_ID, sessionId: member.sessionId });
            recordConsumedPrefix(candidate);
            break;
          }
        }
        continue;
      }
      const label = member.sessionLabel?.trim() || '';
      if (label && matchedNames.has(label.toLowerCase())) {
        addTarget({ taskId: member.taskId, ...(member.sessionId ? { sessionId: member.sessionId } : {}) });
        recordConsumedPrefix(label);
        continue;
      }
      const title = member.taskTitle?.trim() || '';
      if (title && matchedNames.has(title.toLowerCase())) {
        addTarget({ taskId: member.taskId, ...(member.sessionId ? { sessionId: member.sessionId } : {}) });
        recordConsumedPrefix(title);
      }
    }
    for (const unassigned of snapshot.unassignedTasks) {
      if (unassigned.taskId === OWNER_TASK_ID) continue;
      const title = unassigned.taskTitle?.trim() || '';
      if (title && matchedNames.has(title.toLowerCase())) {
        addTarget({ taskId: unassigned.taskId });
        recordConsumedPrefix(title);
      }
    }
    for (const agent of localAgents) {
      const agentName = agent.name?.trim() || '';
      if (!agentName || !matchedNames.has(agentName.toLowerCase())) continue;
      const target = await resolveTargetForLocalAgent(agent);
      if (target) {
        addTarget(target);
        recordConsumedPrefix(agentName);
      }
    }
  }

  const rawTokens = [
    ...explicitTokens,
    ...inlineTokens.filter((token) => !consumedInlinePrefixes.has(token.toLowerCase())),
  ];

  for (const token of rawTokens) {
    const lowerToken = token.toLowerCase();

    // 1. Structured agent key (`agent:<nodeId>:<agentId>` or `<nodeId>:agent:<agentId>`):
    //    must be parsed BEFORE `parseGroupMemberIdTarget` so it is never split into `nodeId = 'agent'`.
    const effectiveAssignedNodeId = origin === 'downstream' ? assignedNodeIdOnHub : null;
    if (token.includes(':')) {
      const parsedAgent = parseAgentMentionToken(token);
      if (parsedAgent) {
        if (isSameParticipantNode(parsedAgent.nodeId, ownedNodeLower, effectiveAssignedNodeId)) {
          const matchedAgent = ensureLocalAgents().find(
            (a) => a.id.trim().toLowerCase() === parsedAgent.agentId,
          );
          if (matchedAgent) {
            const target = await resolveTargetForLocalAgent(matchedAgent);
            if (target) addTarget(target);
          } else {
            const snapshot = await ensureLocalSnapshot();
            const matchedMember = snapshot.members.find(
              (m) =>
                m.taskId.toLowerCase() === parsedAgent.agentId
                || m.sessionLabel?.trim().toLowerCase() === parsedAgent.agentId,
            );
            if (matchedMember) {
              addTarget({
                taskId: matchedMember.taskId,
                ...(matchedMember.sessionId ? { sessionId: matchedMember.sessionId } : {}),
                agentId: parsedAgent.agentId,
              });
            } else if (parsedAgent.agentId !== OWNER_TASK_ID) {
              addTarget({ taskId: parsedAgent.agentId, agentId: parsedAgent.agentId });
            }
          }
        }
        continue;
      }
    }

    // 2. Canonical participant key (`session:<nodeId>:<taskId>:<sessionId>` or `task:<nodeId>:<taskId>`).
    if (lowerToken.startsWith('session:') || lowerToken.startsWith('task:')) {
      const parsed = parseParticipantKey(token);
      if (parsed && parsed.taskId && isSameParticipantNode(parsed.nodeId, ownedNodeLower, effectiveAssignedNodeId)) {
        addTarget({
          taskId: parsed.taskId,
          ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
        });
      }
      continue;
    }

    // 3. Explicit `memberId` (`<nodeId>:<taskId>:<sessionId|pty:...|unassigned>`).
    if (token.includes(':')) {
      const parsed = parseGroupMemberIdTarget(token);
      if (parsed && isSameParticipantNode(parsed.nodeId, ownedNodeLower, effectiveAssignedNodeId)) {
        addTarget({
          taskId: parsed.taskId,
          ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
        });
      }
      continue;
    }

    // 4. Unqualified token (`sessionId`, `sessionLabel`, `agentId`, `agent.name`, `taskId`, `@handle`, `taskTitle`):
    //    match against this machine's active local members, agents, and unassigned tasks.
    const snapshot = await ensureLocalSnapshot();

    let matchedBySessionOrAgent = false;
    for (const member of snapshot.members) {
      if (member.taskId === OWNER_TASK_ID) {
        // Unqualified `_friday` session aliases (`@星期五-high`, `@high`, `<sid>`) only bind on the local Hub.
        if (origin !== 'local' || !member.sessionId) continue;
        if (
          member.sessionId.toLowerCase() === lowerToken
          || (member.sessionLabel && matchesOwnerSessionLabel(member.sessionLabel, lowerToken))
        ) {
          addTarget({ taskId: OWNER_TASK_ID, sessionId: member.sessionId });
          matchedBySessionOrAgent = true;
        }
        continue;
      }
      if (member.sessionId && member.sessionId.toLowerCase() === lowerToken) {
        addTarget({ taskId: member.taskId, sessionId: member.sessionId });
        matchedBySessionOrAgent = true;
      } else if (member.sessionLabel && member.sessionLabel.trim().toLowerCase() === lowerToken) {
        addTarget({ taskId: member.taskId, ...(member.sessionId ? { sessionId: member.sessionId } : {}) });
        matchedBySessionOrAgent = true;
      }
    }
    for (const agent of ensureLocalAgents()) {
      if (
        agent.id.trim().toLowerCase() === lowerToken
        || agent.name.trim().toLowerCase() === lowerToken
      ) {
        const target = await resolveTargetForLocalAgent(agent);
        if (target) {
          addTarget(target);
          matchedBySessionOrAgent = true;
        }
      }
    }
    if (matchedBySessionOrAgent) continue;

    for (const member of snapshot.members) {
      if (member.taskId === OWNER_TASK_ID) continue;
      if (
        member.taskId.toLowerCase() === lowerToken
        || member.taskTitle.trim().toLowerCase() === lowerToken
      ) {
        addTarget({ taskId: member.taskId });
      }
    }
    for (const unassigned of snapshot.unassignedTasks) {
      if (unassigned.taskId === OWNER_TASK_ID) continue;
      if (
        unassigned.taskId.toLowerCase() === lowerToken
        || unassigned.taskTitle.trim().toLowerCase() === lowerToken
      ) {
        addTarget({ taskId: unassigned.taskId });
      }
    }
  }

  // If a task already has explicit session-level or agent-level targets matched, don't also emit a redundant task-level target.
  const tasksWithPinnedTarget = new Set([
    ...sessionTargets.map((t) => t.taskId.toLowerCase()),
    ...agentTargets.map((t) => t.taskId.toLowerCase()),
  ]);
  return [
    ...sessionTargets,
    ...agentTargets,
    ...taskTargets.filter((t) => !tasksWithPinnedTarget.has(t.taskId.toLowerCase())),
  ];
}

function isOwnerParticipant(participant: GroupChannelParticipant): boolean {
  return (
    participant.kind === 'owner'
    || (participant.taskId === OWNER_TASK_ID && (participant.nodeId === LOCAL_NODE_ID || participant.nodeId === 'hub'))
  );
}

function isAgentToAgentDm(channel: GroupChannelRecord): boolean {
  if (channel.kind !== 'dm') return false;
  if (channel.participants.length < 2) return false;
  if (channel.participants.some((participant) => isOwnerParticipant(participant))) return false;
  return channel.participants.every((participant) => participant.kind === 'task' || participant.kind === 'session');
}

function summarizeRecentOutput(raw: string): string {
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const tail = lines.slice(-3).join(' / ');
  return tail.length > 220 ? `${tail.slice(0, 217)}...` : tail;
}

function extractNormalizedMessageBody(msg: GroupMessageRecord): string {
  if (msg.kind === 'report') {
    const parts = [
      msg.background ? `背景：${msg.background}` : null,
      msg.conclusion ? `结论：${msg.conclusion}` : null,
      !msg.background && !msg.conclusion ? msg.content : null,
    ].filter(Boolean);
    return parts.join(' | ').replace(/\s+/g, ' ').trim();
  }
  return (msg.content || msg.conclusion || '').replace(/\s+/g, ' ').trim();
}

function sliceSafeUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function formatMessageSummaryBody(
  msg: GroupMessageRecord,
  maxBodyChars = MAX_WAKEUP_MESSAGE_BODY_CHARS,
): string {
  const raw = extractNormalizedMessageBody(msg);
  let body = raw;
  if (raw.length > maxBodyChars) {
    const clipped = sliceSafeUtf16(raw, maxBodyChars).trimEnd();
    body = `${clipped}…（原文共 ${raw.length} 字，完整内容请调用 read_group_messages 查看）`;
  }
  return msg.artifacts.length > 0 ? `${body} | 附件：${msg.artifacts.join(', ')}` : body;
}

function formatBatchMessageSummaryBodies(
  messages: GroupMessageRecord[],
  options?: {
    maxMessageChars?: number;
    maxBatchChars?: number;
  },
): string[] {
  if (messages.length === 0) return [];
  const maxMessageChars = Math.max(1, options?.maxMessageChars ?? MAX_WAKEUP_MESSAGE_BODY_CHARS);
  const maxBatchChars = Math.max(maxMessageChars, options?.maxBatchChars ?? MAX_WAKEUP_BATCH_BODY_CHARS);

  const desired = messages.map((msg) => Math.min(extractNormalizedMessageBody(msg).length, maxMessageChars));
  const totalDesired = desired.reduce((acc, len) => acc + len, 0);

  if (totalDesired <= maxBatchChars) {
    return messages.map((msg) => formatMessageSummaryBody(msg, maxMessageChars));
  }

  // Over batch budget: guarantee the newest message can retain up to `maxMessageChars`,
  // reserve a readable floor for earlier messages, then distribute remaining budget newest-first.
  const count = messages.length;
  const newestDesired = desired[count - 1];
  const olderFloor = count <= 1
    ? maxMessageChars
    : Math.max(
        1,
        Math.min(
          MIN_WAKEUP_OLDER_MESSAGE_BODY_CHARS,
          Math.floor((maxBatchChars - newestDesired) / (count - 1)),
        ),
      );

  const allocated = desired.map((len, idx) =>
    idx === count - 1 ? newestDesired : Math.min(len, olderFloor),
  );
  let remaining = Math.max(0, maxBatchChars - allocated.reduce((acc, len) => acc + len, 0));

  for (let i = count - 2; i >= 0 && remaining > 0; i -= 1) {
    const extraNeed = desired[i] - allocated[i];
    if (extraNeed <= 0) continue;
    const grant = Math.min(extraNeed, remaining);
    allocated[i] += grant;
    remaining -= grant;
  }

  return messages.map((msg, idx) => formatMessageSummaryBody(msg, allocated[idx]));
}

const SQLITE_UTC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Formats a message timestamp into a compact local-time prefix for terminal wakeup prompts:
 * - Same local calendar day as `nowMs`: `[HH:mm]` (e.g. `[20:18]`)
 * - Different local calendar day: `[MM-DD HH:mm]` (e.g. `[12-06 18:30]`)
 * - Missing or unparseable timestamp: `''` (smoothly omitted).
 */
export function formatWakeupMessageTime(
  createdAt: string | null | undefined,
  nowMs = Date.now(),
): string {
  if (typeof createdAt !== 'string') return '';
  const trimmed = createdAt.trim();
  if (!trimmed) return '';
  const normalized = SQLITE_UTC_TIMESTAMP_REGEX.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const parsedMs = Date.parse(normalized);
  if (!Number.isFinite(parsedMs)) return '';

  const msgDate = new Date(parsedMs);
  const nowDate = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  const hh = pad2(msgDate.getHours());
  const mm = pad2(msgDate.getMinutes());
  const isSameLocalDay =
    msgDate.getFullYear() === nowDate.getFullYear()
    && msgDate.getMonth() === nowDate.getMonth()
    && msgDate.getDate() === nowDate.getDate();

  if (isSameLocalDay) {
    return `[${hh}:${mm}]`;
  }
  const month = pad2(msgDate.getMonth() + 1);
  const day = pad2(msgDate.getDate());
  return `[${month}-${day} ${hh}:${mm}]`;
}

function resolveUserSenderLabel(msg: GroupMessageRecord): string {
  return msg.senderName?.trim() || '用户';
}

const MCP_REPLY_VISIBILITY_NOTICE =
  '重要：你在终端直接打印的文字在聊天窗口中不可见！凡是需要回复用户/对方，必须调用 `friday-group` MCP 的 `send_group_message` 发回本频道（如 Claude Code 延迟加载了 MCP 工具，请先用 `ToolSearch` 搜索加载 `send_group_message` 再调用）。';

/** Formats a compact batch wakeup prompt for `_friday` summarizing unread main-group messages. */
export function buildOwnerWakeupPrompt(
  messages: GroupMessageRecord[],
  options?: { targetSessionId?: string; nowMs?: number },
): string {
  const sessionHint = options?.targetSessionId ? `、sessionId="${options.targetSessionId}"` : '';
  const nowMs = options?.nowMs ?? Date.now();
  const header = `[总工作群新消息 · 共 ${messages.length} 条] 请审阅以下消息并决定下一步统筹动作（可调用 list_group_members 查看全群在线成员；回复总工作群请调用 send_group_message 且务必带 taskId="_friday"${sessionHint}；如需私下跟进某个任务或具体会话请直接用 send_group_message 指定 toTaskId / toSessionId / toNodeId / toMemberId 发起单聊；仅在需要用户拍板、审批或存在阻塞异常时再 @用户 或设置 needsUserAttention=true；${MCP_REPLY_VISIBILITY_NOTICE}）：`;
  const bodies = formatBatchMessageSummaryBodies(messages);
  const lines = messages.map((msg, idx) => {
    const body = bodies[idx];
    const attentionFlag = msg.needsUserAttention ? ' [需关注]' : '';
    const timeTag = formatWakeupMessageTime(msg.createdAt, nowMs);
    const timePrefix = timeTag ? `${timeTag} ` : '';
    if (msg.senderType === 'user' && msg.kind !== 'system_fallback') {
      return `- ${timePrefix}[${resolveUserSenderLabel(msg)}]${attentionFlag} ${body}`;
    }
    const origin = [msg.nodeName || msg.nodeId, msg.taskTitle || msg.taskId || msg.senderName]
      .filter(Boolean)
      .join(' · ');
    const kindLabel = msg.kind === 'system_fallback' ? '系统告警' : '群聊';
    const memberId = msg.taskId && msg.sessionId
      ? buildGroupMemberId({ nodeId: msg.nodeId, taskId: msg.taskId, sessionId: msg.sessionId })
      : null;
    const mentionHandle = msg.taskId ? buildGroupMentionHandle(msg.taskId) : null;
    const identityTags = [
      memberId ? `member=${memberId}` : null,
      mentionHandle ? `handle=${mentionHandle}` : null,
    ].filter(Boolean);
    const identitySuffix = identityTags.length > 0 ? ` (${identityTags.join(', ')})` : '';
    return `- ${timePrefix}[${kindLabel}][${origin}]${identitySuffix}${attentionFlag} ${body}`;
  });
  return `${header}\n${lines.join('\n')}`;
}

const USER_MUST_REPLY_NOTICE =
  '用户亲自发来的消息（哪怕只是 `hello` 或简短问候）务必调用 `send_group_message` 简短回复，切勿沉默';

/** Formats a wakeup prompt for a task or specific session receiving unread messages inside a transparent 1-on-1 DM channel. */
export function buildDmWakeupPrompt(options: {
  channelId: string;
  targetTaskId: string;
  targetSessionId?: string;
  messages: GroupMessageRecord[];
  nowMs?: number;
}): string {
  const { channelId, targetTaskId, targetSessionId, messages } = options;
  const nowMs = options.nowMs ?? Date.now();
  const sessionHint = targetSessionId ? `、sessionId="${targetSessionId}"` : '';
  const hasUserMessage = messages.some((msg) => msg.senderType === 'user');
  const replyPolicy = hasUserMessage
    ? USER_MUST_REPLY_NOTICE
    : '如果只是确认收到且无实质补充或新任务，无需再发客套回复以免造成无效循环对话';
  const header = `[单聊新消息 · 频道 ${channelId} · 共 ${messages.length} 条] 请审阅以下单聊消息并按需处理（如需回复对方请调用 friday-group MCP 的 send_group_message，传入 channelId="${channelId}"、taskId="${targetTaskId}"${sessionHint} 和自然聊天 content；${MCP_REPLY_VISIBILITY_NOTICE}${replyPolicy}）：`;
  const bodies = formatBatchMessageSummaryBodies(messages);
  const lines = messages.map((msg, idx) => {
    const origin = msg.senderType === 'user'
      ? resolveUserSenderLabel(msg)
      : msg.senderType === 'owner'
        ? (msg.senderName?.trim() || OWNER_DISPLAY_NAME)
        : [msg.nodeName || msg.nodeId, msg.taskTitle || msg.taskId || msg.senderName]
          .filter(Boolean)
          .join(' · ');
    const body = bodies[idx];
    const attentionFlag = msg.needsUserAttention ? ' [需关注]' : '';
    const timeTag = formatWakeupMessageTime(msg.createdAt, nowMs);
    const timePrefix = timeTag ? `${timeTag} ` : '';
    return `- ${timePrefix}[${origin}]${attentionFlag} ${body}`;
  });
  return `${header}\n${lines.join('\n')}`;
}

/** Formats a wakeup prompt for a project member receiving targeted triggering message(s) in a project-scoped group chat (`project:<uuid>`). */
export function buildProjectGroupWakeupPrompt(options: {
  channelId: string;
  channelTitle: string;
  targetTaskId: string;
  targetSessionId?: string;
  projectDir?: string | null;
  repos?: string[];
  messages: GroupMessageRecord[];
  /** Unread non-system messages between the member's previous read cursor and the earliest triggering message that were intentionally skipped to avoid context bloat. */
  skippedBackgroundCount?: number;
  /** True when earlier channel history exists before the earliest triggering message (enables on-demand `beforeId` hint even when `skippedBackgroundCount === 0`). */
  hasEarlierHistory?: boolean;
  nowMs?: number;
}): string {
  const {
    channelId,
    channelTitle,
    targetTaskId,
    targetSessionId,
    projectDir,
    repos,
    messages,
    skippedBackgroundCount = 0,
    hasEarlierHistory = false,
  } = options;
  const nowMs = options.nowMs ?? Date.now();
  const sessionHint = targetSessionId ? `、sessionId="${targetSessionId}"` : '';
  const hasUserMessage = messages.some((msg) => msg.senderType === 'user');
  const replyPolicy = hasUserMessage
    ? USER_MUST_REPLY_NOTICE
    : '如果只是确认收到且无实质补充，无需回复以免造成无效循环对话';
  const header = `[项目群新消息 · ${channelTitle} (${channelId}) · 共 ${messages.length} 条] 请审阅以下项目群消息并按需处理（如需在项目群回复请调用 friday-group MCP 的 send_group_message，传入 channelId="${channelId}"、taskId="${targetTaskId}"${sessionHint} 和自然聊天 content；${MCP_REPLY_VISIBILITY_NOTICE}${replyPolicy}）：`;
  const cleanProjectDir = projectDir?.trim() || '';
  const cleanRepos = (repos ?? []).map((item) => item.trim()).filter(Boolean);
  const contextParts = [
    cleanProjectDir ? `项目目录：\`${cleanProjectDir}\`` : null,
    cleanRepos.length > 0 ? `关联仓库：${cleanRepos.map((repo) => `\`${repo}\``).join('、')}` : null,
  ].filter(Boolean);
  const contextLine = contextParts.length > 0 ? `\n${contextParts.join(' · ')}` : '';
  const earliestTriggerId = messages[0]?.id;
  const safeSkipped = Number.isFinite(skippedBackgroundCount) ? Math.max(0, Math.floor(skippedBackgroundCount)) : 0;
  let historyHintLine = '';
  if (earliestTriggerId && earliestTriggerId > 0) {
    if (safeSkipped > 0) {
      historyHintLine = `\n上下文提示：本群此前另有 ${safeSkipped} 条背景消息未一并注入，如缺上下文请调用 \`friday-group\` MCP 的 \`read_group_messages\`，传入 \`channelId="${channelId}"\`、\`beforeId=${earliestTriggerId}\`、\`limit=15\` 按需往前翻看。`;
    } else if (hasEarlierHistory) {
      historyHintLine = `\n上下文提示：如需回顾更早历史讨论，可调用 \`friday-group\` MCP 的 \`read_group_messages\`，传入 \`channelId="${channelId}"\`、\`beforeId=${earliestTriggerId}\`、\`limit=15\` 按需往前翻看。`;
    }
  }
  const bodies = formatBatchMessageSummaryBodies(messages);
  const lines = messages.map((msg, idx) => {
    const origin = msg.senderType === 'user'
      ? resolveUserSenderLabel(msg)
      : msg.senderType === 'owner'
        ? (msg.senderName?.trim() || OWNER_DISPLAY_NAME)
        : [msg.nodeName || msg.nodeId, msg.senderName || msg.taskTitle || msg.taskId]
          .filter(Boolean)
          .join(' · ');
    const body = bodies[idx];
    const attentionFlag = msg.needsUserAttention ? ' [需关注]' : '';
    const timeTag = formatWakeupMessageTime(msg.createdAt, nowMs);
    const timePrefix = timeTag ? `${timeTag} ` : '';
    return `- ${timePrefix}[${origin}]${attentionFlag} ${body}`;
  });
  return `${header}${contextLine}${historyHintLine}\n${lines.join('\n')}`;
}

/** Formats a wakeup prompt when the human operator (`user`) explicitly `@`mentions a member in the Main Group. */
export function buildMainGroupUserMentionPrompt(options: {
  targetTaskId: string;
  targetSessionId?: string;
  messages: GroupMessageRecord[];
  nowMs?: number;
}): string {
  const { targetTaskId, targetSessionId, messages } = options;
  const nowMs = options.nowMs ?? Date.now();
  const sessionHint = targetSessionId ? `、sessionId="${targetSessionId}"` : '';
  const header = `[总工作群 · 用户 @了你 · 共 ${messages.length} 条] 用户在总工作群点名了你，请审阅并按需处理（如需在总工作群回复请调用 friday-group MCP 的 send_group_message，传入 channelId="group"、taskId="${targetTaskId}"${sessionHint} 和自然聊天 content；${MCP_REPLY_VISIBILITY_NOTICE}若需私下跟进也可直接发单聊）：`;
  const bodies = formatBatchMessageSummaryBodies(messages);
  const lines = messages.map((msg, idx) => {
    const senderLabel = msg.senderType === 'user'
      ? resolveUserSenderLabel(msg)
      : (msg.senderName?.trim() || '用户');
    const body = bodies[idx];
    const attentionFlag = msg.needsUserAttention ? ' [需关注]' : '';
    const timeTag = formatWakeupMessageTime(msg.createdAt, nowMs);
    const timePrefix = timeTag ? `${timeTag} ` : '';
    return `- ${timePrefix}[${senderLabel}]${attentionFlag} ${body}`;
  });
  return `${header}\n${lines.join('\n')}`;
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

/** Builds the concise onboarding prompt delivered when an agent is newly bound to a project. */
export function buildProjectOnboardingPrompt(input: ProjectOnboardingWakeupInput): string {
  const roleLabel = input.memberRole?.trim().toLowerCase() === 'pm' ? '项目 PM' : '项目成员';
  const cleanTitle = input.projectTitle.trim() || input.projectId;
  const cleanDir = input.projectDir?.trim() || '';
  const cleanRepos = (input.repos ?? []).map((item) => item.trim()).filter(Boolean);
  const lines = [
    `[项目入组通知 · ${cleanTitle}] 你已被绑定加入项目「${cleanTitle}」（项目 ID：${input.projectId}，角色：${roleLabel}，项目专属群：${input.projectChannelId}）。`,
  ];
  if (cleanDir) {
    lines.push(`- 项目文档目录：\`${cleanDir}\`（请重点阅读其中的 \`README.md\`、\`SUMMARY.md\`、\`AGENTS.md\` 等文档）。`);
  }
  if (cleanRepos.length > 0) {
    lines.push(`- 关联代码仓库：${cleanRepos.map((repo) => `\`${repo}\``).join('、')}。`);
  }
  lines.push(
    '请按以下 3 步完成入组准备：',
    '1. 立即通读项目文档，了解项目背景、目标、约束与当前进展；',
    '2. 将关键上下文摘要沉淀写入你自己的 `memory.md`；',
    `3. 读完后在项目群调用 \`friday-group\` MCP 的 \`send_group_message\`（传入 \`channelId="${input.projectChannelId}"\`、\`taskId="${input.projectId}"\`）发 1-2 句简短报到，确认已入组读完文档、随时待命（禁止发长文，禁止 \`@用户\`，不要设置 \`needsUserAttention\`）。`,
  );
  return lines.join('\n');
}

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

function getReaderIdForTarget(taskId: string, pinnedSessionId?: string, agentId?: string): string {
  if (pinnedSessionId?.trim()) {
    return buildSessionParticipantKey(LOCAL_NODE_ID, taskId, pinnedSessionId.trim());
  }
  if (agentId?.trim()) {
    return buildAgentParticipantKey(LOCAL_NODE_ID, agentId.trim());
  }
  return taskId === OWNER_TASK_ID
    ? OWNER_READER_ID
    : buildTaskParticipantKey(LOCAL_NODE_ID, taskId);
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

  const trackedPtys = new Map<string, TrackedPtyState>();
  const announcedCrashExits = new Set<string>();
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
  const pendingDeliveryConfirmations = new Map<string, PendingDeliveryConfirmation>();
  let deliveryConfirmationSeq = 0;
  let isStopped = false;
  let pollInFlight = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribeLifecycle: (() => void) | null = null;
  let unsubscribeMessageCreated: (() => void) | null = null;
  let unregisterHotPtyProtection: (() => void) | null = null;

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

  const clearDeliveryConfirmationTimer = (conf: PendingDeliveryConfirmation): void => {
    if (conf.timer) {
      clearTimeout(conf.timer);
      conf.timer = null;
    }
  };

  const completeDeliveryConfirmation = (conf: PendingDeliveryConfirmation): void => {
    clearDeliveryConfirmationTimer(conf);
    conf.stage = 'done';
    const current = pendingDeliveryConfirmations.get(conf.confirmKey);
    if (current && current.id === conf.id) {
      pendingDeliveryConfirmations.delete(conf.confirmKey);
    }
  };

  const resolveDeliverySnapshot = (conf: PendingDeliveryConfirmation): ManagedPtyStatusSnapshot | null => {
    if (dependencies.getPtySnapshot) {
      return dependencies.getPtySnapshot({
        taskId: conf.taskId,
        provider: conf.provider,
        sessionId: conf.sessionId,
        ptyKey: conf.ptyKey,
        busyGraceMs: 0,
      });
    }
    if (!hasCustomSnapshotProvider) {
      return getManagedPtySnapshot({
        taskId: conf.taskId,
        provider: conf.provider,
        sessionId: conf.sessionId,
        ptyKey: conf.ptyKey,
        busyGraceMs: 0,
      });
    }
    const findMatch = (snapshots: ManagedPtyStatusSnapshot[]): ManagedPtyStatusSnapshot | null => {
      if (conf.ptyKey) {
        const byKey = snapshots.find((snap) => snap.ptyKey === conf.ptyKey);
        if (byKey) return byKey;
      }
      if (conf.sessionId) {
        const targetLower = conf.sessionId.toLowerCase();
        const bySession = snapshots.find(
          (snap) => snap.provider === conf.provider && snap.sessionId?.toLowerCase() === targetLower,
        );
        if (bySession) return bySession;
      }
      return null;
    };
    const fromAll = findMatch(listAllPtySnapshots());
    if (fromAll) return fromAll;
    const boundSessions = conf.sessionId ? [{ provider: conf.provider, id: conf.sessionId }] : [];
    return findMatch(listTaskPtySnapshots(conf.taskId, boundSessions));
  };

  const isMessageFromConfirmationTarget = (
    message: GroupMessageRecord,
    conf: PendingDeliveryConfirmation,
  ): boolean => {
    if (message.nodeId && message.nodeId !== LOCAL_NODE_ID) return false;
    if (message.senderType !== 'member' && message.senderType !== 'owner') return false;
    if (conf.sessionId) {
      if (message.sessionId) {
        return message.sessionId.toLowerCase() === conf.sessionId.toLowerCase();
      }
      return conf.taskId === OWNER_TASK_ID && message.senderType === 'owner';
    }
    if (message.taskId && message.taskId === conf.taskId) return true;
    return conf.taskId === OWNER_TASK_ID && message.senderType === 'owner';
  };

  const hasTargetRepliedAfterDispatch = (conf: PendingDeliveryConfirmation): boolean => {
    if (conf.repliedObserved) return true;
    const recent = groupChatService.repository.listMessages({
      channelId: conf.channelId,
      sinceId: conf.baselineMessageId,
      limit: 50,
    });
    if (recent.messages.some((msg) => msg.id > conf.baselineMessageId && isMessageFromConfirmationTarget(msg, conf))) {
      conf.repliedObserved = true;
      return true;
    }
    return false;
  };

  const evaluateDeliveryConfirmation = (conf: PendingDeliveryConfirmation): DeliveryCheckOutcome => {
    if (conf.turnIdleObserved) {
      return { status: 'confirmed', reason: 'turn_idle' };
    }
    if (hasTargetRepliedAfterDispatch(conf)) {
      return { status: 'confirmed', reason: 'replied' };
    }

    const snapshot = resolveDeliverySnapshot(conf);
    if (!snapshot || !snapshot.alive || snapshot.state === 'exited') {
      return { status: 'aborted', reason: 'pty_exited' };
    }
    if (snapshot.externalLockDetected || snapshot.state === 'external_locked') {
      return { status: 'aborted', reason: 'external_locked' };
    }
    if (snapshot.userTypingActive) {
      return { status: 'aborted', reason: 'user_typing' };
    }
    if (snapshot.pendingInjection === true) {
      return { status: 'pending_injection' };
    }

    if (snapshot.busy || snapshot.state === 'running') {
      return { status: 'confirmed', reason: 'pty_busy' };
    }

    const agyModifiedMs = snapshot.agySummary?.lastModifiedAt
      ? Date.parse(snapshot.agySummary.lastModifiedAt)
      : Number.NaN;
    if (
      snapshot.agySummary?.status === 'running'
      || (
        Number.isFinite(agyModifiedMs)
        && agyModifiedMs >= conf.dispatchedAt - 500
        && (conf.baselineAgyLastModifiedMs === null || agyModifiedMs > conf.baselineAgyLastModifiedMs)
      )
    ) {
      return { status: 'confirmed', reason: 'agy_activity' };
    }

    if (
      typeof snapshot.claudeStatusUpdatedAt === 'number'
      && Number.isFinite(snapshot.claudeStatusUpdatedAt)
      && snapshot.claudeStatusUpdatedAt >= conf.dispatchedAt
      && (conf.baselineClaudeStatusUpdatedAt === null || snapshot.claudeStatusUpdatedAt > conf.baselineClaudeStatusUpdatedAt)
    ) {
      return { status: 'confirmed', reason: 'claude_activity' };
    }

    return { status: 'unconfirmed', snapshot };
  };

  const notifyDeliveryConfirmationMessageCreated = (message: GroupMessageRecord): void => {
    if (pendingDeliveryConfirmations.size === 0) return;
    const messageChannelId = message.channelId || MAIN_GROUP_CHANNEL_ID;
    for (const conf of [...pendingDeliveryConfirmations.values()]) {
      if (conf.channelId !== messageChannelId) continue;
      if (message.id <= conf.baselineMessageId) continue;
      if (isMessageFromConfirmationTarget(message, conf)) {
        conf.repliedObserved = true;
        completeDeliveryConfirmation(conf);
      }
    }
  };

  const notifyDeliveryConfirmationLifecycle = (event: ManagedPtyLifecycleEvent): void => {
    if (pendingDeliveryConfirmations.size === 0) return;
    for (const conf of [...pendingDeliveryConfirmations.values()]) {
      const matchesKey = Boolean(conf.ptyKey && event.ptyKey === conf.ptyKey);
      const matchesSession = !conf.ptyKey
        && event.taskId === conf.taskId
        && Boolean(event.sessionId && conf.sessionId && event.sessionId.toLowerCase() === conf.sessionId.toLowerCase());
      if (!matchesKey && !matchesSession) continue;

      if (event.type === 'exit') {
        completeDeliveryConfirmation(conf);
        continue;
      }
      if (event.type === 'turn_idle') {
        const afterDispatch = conf.stage !== 'awaiting_injection'
          || (event.lastDispatchedAt !== null && event.lastDispatchedAt >= conf.dispatchedAt - 500);
        if (afterDispatch) {
          conf.turnIdleObserved = true;
          completeDeliveryConfirmation(conf);
        }
      }
    }
  };

  const scheduleDeliveryConfirmation = (params: {
    wakeKey: string;
    taskId: string;
    channelId: string;
    provider: DispatchProvider;
    sessionId: string | null;
    ptyKey: string | null;
    cwd: string;
    prompt: string;
    dispatchStatus: 'reused' | 'created';
    dispatchedAt: number;
    pendingInjection?: boolean;
    baselineMessageId: number;
    baselineAgyLastModifiedMs: number | null;
    baselineClaudeStatusUpdatedAt: number | null;
    onSessionBound?: (sessionId: string) => void;
  }): PendingDeliveryConfirmation | null => {
    if (isStopped || deliveryConfirmDelayMs <= 0) {
      return null;
    }

    const confirmKey = params.ptyKey || params.wakeKey;
    const existing = pendingDeliveryConfirmations.get(confirmKey);
    if (existing) {
      completeDeliveryConfirmation(existing);
    }

    const shouldAwaitInjection = params.dispatchStatus === 'created' || params.pendingInjection === true;
    const conf: PendingDeliveryConfirmation = {
      id: ++deliveryConfirmationSeq,
      confirmKey,
      wakeKey: params.wakeKey,
      taskId: params.taskId,
      channelId: params.channelId,
      provider: params.provider,
      sessionId: params.sessionId,
      ptyKey: params.ptyKey,
      cwd: params.cwd,
      prompt: params.prompt,
      dispatchStatus: params.dispatchStatus,
      dispatchedAt: params.dispatchedAt,
      baselineMessageId: params.baselineMessageId,
      baselineAgyLastModifiedMs: params.baselineAgyLastModifiedMs,
      baselineClaudeStatusUpdatedAt: params.baselineClaudeStatusUpdatedAt,
      onSessionBound: params.onSessionBound,
      stage: shouldAwaitInjection ? 'awaiting_injection' : 'awaiting_confirm',
      injectionWaitStartedAt: now(),
      turnIdleObserved: false,
      repliedObserved: false,
      timer: null,
    };

    const isStale = (): boolean =>
      isStopped
      || conf.stage === 'done'
      || pendingDeliveryConfirmations.get(confirmKey)?.id !== conf.id;

    const scheduleStep = (delayMs: number, handler: () => void): void => {
      clearDeliveryConfirmationTimer(conf);
      if (isStale()) return;
      const timer = setTimeout(() => {
        conf.timer = null;
        if (isStale()) return;
        try {
          handler();
        } catch (error) {
          console.warn(
            `[WARN] GroupChat delivery confirmation error for ${conf.confirmKey}:`,
            error instanceof Error ? error.message : String(error),
          );
          completeDeliveryConfirmation(conf);
        }
      }, Math.max(0, delayMs));
      timer.unref?.();
      conf.timer = timer;
    };

    const runStage2RetryCheck = (): void => {
      const outcome = evaluateDeliveryConfirmation(conf);
      if (outcome.status === 'confirmed') {
        console.log(
          `[INFO] GroupChat delivery confirmed after stage 1 Enter nudge taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} ptyKey=${conf.ptyKey ?? '-'} channelId=${conf.channelId} reason=${outcome.reason}`,
        );
        completeDeliveryConfirmation(conf);
        return;
      }
      if (outcome.status === 'aborted' || outcome.status === 'pending_injection') {
        completeDeliveryConfirmation(conf);
        return;
      }

      // Strictly rate-limited to at most ONE full re-dispatch (never sends Ctrl+C, never re-arms confirmation).
      completeDeliveryConfirmation(conf);
      try {
        const retryResult = dispatchPty({
          taskId: conf.taskId,
          provider: conf.provider,
          sessionId: conf.sessionId ?? undefined,
          cwd: conf.cwd,
          prompt: conf.prompt,
          onSessionBound: conf.onSessionBound,
        });
        console.warn(
          `[WARN] GroupChat delivery unconfirmed after stage 1 Enter nudge (stage 2: single re-dispatch) taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} ptyKey=${conf.ptyKey ?? '-'} channelId=${conf.channelId} retryStatus=${retryResult.status} retryPtyKey=${retryResult.ptyKey ?? '-'}`,
        );
      } catch (error) {
        console.warn(
          `[WARN] GroupChat delivery stage 2 re-dispatch failed taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} ptyKey=${conf.ptyKey ?? '-'} channelId=${conf.channelId}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    };

    const runStage1ConfirmCheck = (): void => {
      const outcome = evaluateDeliveryConfirmation(conf);
      if (outcome.status === 'confirmed' || outcome.status === 'aborted') {
        completeDeliveryConfirmation(conf);
        return;
      }
      if (outcome.status === 'pending_injection') {
        if (now() - conf.injectionWaitStartedAt >= deliveryInjectionMaxWaitMs) {
          completeDeliveryConfirmation(conf);
          return;
        }
        conf.stage = 'awaiting_injection';
        scheduleStep(Math.max(10, deliveryInjectionPollMs), runInjectionWaitPoll);
        return;
      }

      const targetPtyKey = conf.ptyKey ?? outcome.snapshot.ptyKey;
      if (!targetPtyKey) {
        console.warn(
          `[WARN] GroupChat delivery unconfirmed after ${deliveryConfirmDelayMs}ms (stage 1 skipped: missing ptyKey) taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} channelId=${conf.channelId}`,
        );
        completeDeliveryConfirmation(conf);
        return;
      }

      const nudge = nudgePtyEnter(targetPtyKey);
      console.warn(
        `[WARN] GroupChat delivery unconfirmed after ${deliveryConfirmDelayMs}ms (stage 1: Enter nudge) taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} ptyKey=${targetPtyKey} channelId=${conf.channelId} nudged=${nudge.nudged}${nudge.reason ? ` reason=${nudge.reason}` : ''}`,
      );
      if (
        !nudge.nudged
        && (nudge.reason === 'not_found' || nudge.reason === 'external_locked' || nudge.reason === 'user_typing')
      ) {
        completeDeliveryConfirmation(conf);
        return;
      }

      if (deliveryRetryDelayMs <= 0) {
        completeDeliveryConfirmation(conf);
        return;
      }

      conf.stage = 'awaiting_retry';
      scheduleStep(deliveryRetryDelayMs, runStage2RetryCheck);
    };

    const runInjectionWaitPoll = (): void => {
      const outcome = evaluateDeliveryConfirmation(conf);
      if (outcome.status === 'confirmed' || outcome.status === 'aborted') {
        completeDeliveryConfirmation(conf);
        return;
      }
      if (outcome.status === 'pending_injection') {
        if (now() - conf.injectionWaitStartedAt >= deliveryInjectionMaxWaitMs) {
          console.warn(
            `[WARN] GroupChat delivery confirmation timed out waiting for injection to complete taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} ptyKey=${conf.ptyKey ?? '-'} channelId=${conf.channelId}`,
          );
          completeDeliveryConfirmation(conf);
          return;
        }
        scheduleStep(Math.max(10, deliveryInjectionPollMs), runInjectionWaitPoll);
        return;
      }

      // Injection finished (`pendingInjection === false`): start Stage 1 confirmation window now.
      const completedAtMs = outcome.snapshot.lastInjectionCompletedAt
        ? Date.parse(outcome.snapshot.lastInjectionCompletedAt)
        : Number.NaN;
      if (Number.isFinite(completedAtMs) && completedAtMs > conf.dispatchedAt) {
        conf.dispatchedAt = completedAtMs;
      }
      conf.stage = 'awaiting_confirm';
      scheduleStep(deliveryConfirmDelayMs, runStage1ConfirmCheck);
    };

    pendingDeliveryConfirmations.set(confirmKey, conf);
    if (shouldAwaitInjection) {
      scheduleStep(Math.max(10, deliveryInjectionPollMs), runInjectionWaitPoll);
    } else {
      scheduleStep(deliveryConfirmDelayMs, runStage1ConfirmCheck);
    }
    return conf;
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

  const flushTaskWakeup = async (
    taskId: string,
    preferredChannelId?: string,
    pinnedSessionId?: string,
    agentId?: string,
  ): Promise<OwnerWakeupResult> => {
    const rawPinnedSession = pinnedSessionId?.trim() || undefined;
    const cleanAgentId = agentId?.trim() || undefined;
    const agentRecord = cleanAgentId ? safeGetAgent(cleanAgentId) : null;
    const cleanPinnedSession = rawPinnedSession || agentRecord?.sessionId?.trim() || undefined;
    const wakeKey = buildWakeTargetKey(taskId, rawPinnedSession, cleanAgentId);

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
      if (candidateChannels.length === 0 && taskId === OWNER_TASK_ID && !cleanPinnedSession && !cleanAgentId) {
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
      for (const ch of candidateChannels) {
        const isMainGroupNonOwner = ch === MAIN_GROUP_CHANNEL_ID && taskId !== OWNER_TASK_ID;
        const isMainGroupPinnedOwner = ch === MAIN_GROUP_CHANNEL_ID && taskId === OWNER_TASK_ID && Boolean(cleanPinnedSession);
        let list: GroupMessageRecord[];
        let projectSkippedCount = 0;
        let projectHasEarlierHistory = false;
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
          // Combine recent main-group unread since OWNER_READER_ID + exact boss @mention IDs
          // so the targeted `_friday` session gets full main-group context without ever missing a ping
          // if another `_friday` session concurrently advanced OWNER_READER_ID.
          const unreadFromOwnerCursor = groupChatService.repository.listUnreadForReader(OWNER_READER_ID, {
            channelId: MAIN_GROUP_CHANNEL_ID,
            excludeSenderTypes: ['owner'],
            limit: 50,
          });
          const mergedById = new Map<number, GroupMessageRecord>();
          for (const msg of unreadFromOwnerCursor) {
            mergedById.set(msg.id, msg);
          }
          const mentionIds = pendingMainGroupMentionIds.get(wakeKey);
          if (mentionIds && mentionIds.size > 0) {
            for (const msgId of [...mentionIds]) {
              if (mergedById.has(msgId)) continue;
              const found = groupChatService.repository.getMessageById(msgId);
              if (found && found.channelId === MAIN_GROUP_CHANNEL_ID && found.senderType === 'user') {
                mergedById.set(found.id, found);
              } else {
                mentionIds.delete(msgId);
              }
            }
            if (mentionIds.size === 0) pendingMainGroupMentionIds.delete(wakeKey);
          }
          list = [...mergedById.values()].sort((a, b) => a.id - b.id);
        } else {
          const isProjectCh = isProjectGroupChannelId(ch);
          const projectTriggerKey = isProjectCh ? buildProjectTriggerKey(wakeKey, ch) : '';
          if (isProjectCh) {
            const latestProjectChannel = groupChatService.repository.getChannelById(ch);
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
          } else {
            const rawList = filterOutSelfMessages(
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
      const fallbackAgentSessions = !task && cleanPinnedSession && isDispatchProvider(agentRecord?.provider)
        ? [{ id: cleanPinnedSession, provider: agentRecord.provider }]
        : [];
      const knownSessions = taskSessions.length > 0 ? taskSessions : fallbackAgentSessions;
      const allTaskSnapshots = isUnboundAgentLaunch ? [] : listTaskPtySnapshots(taskId, knownSessions);
      const relevantSnapshots = isUnboundAgentLaunch
        ? []
        : cleanPinnedSession
          ? allTaskSnapshots.filter(
              (snapshot) => snapshot.sessionId?.toLowerCase() === cleanPinnedSession.toLowerCase(),
            )
          : allTaskSnapshots;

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
      const isMainGroupPinnedOwner = selectedChannelId === MAIN_GROUP_CHANNEL_ID && taskId === OWNER_TASK_ID && Boolean(cleanPinnedSession);
      const agentDefaultProvider = isDispatchProvider(agentRecord?.provider) ? agentRecord.provider : null;
      const targetProvider: DispatchProvider | null = idleLiveSnapshot && isDispatchProvider(idleLiveSnapshot.provider)
        ? idleLiveSnapshot.provider
        : boundSession && isDispatchProvider(boundSession.provider)
          ? boundSession.provider
          : agentDefaultProvider
            ?? (isDmChannel || isProjectGroupChannel || isMainGroupMemberMention || isMainGroupPinnedOwner ? 'agy' : null);
      const targetSessionId = isUnboundAgentLaunch
        ? undefined
        : (cleanPinnedSession ?? idleLiveSnapshot?.sessionId ?? boundSession?.id ?? undefined);

      if (!targetProvider) {
        clearChannelPending(wakeKey, selectedChannelId);
        return { status: 'skipped_no_target', pendingCount: unread.length };
      }

      const latestProjectChannelRecord = isProjectGroupChannel
        ? groupChatService.repository.getChannelById(selectedChannelId)
        : null;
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
      const promptNowMs = now();
      const prompt = !isDmChannel && !isProjectGroupChannel && taskId === OWNER_TASK_ID
        ? buildOwnerWakeupPrompt(unread, { targetSessionId: cleanPinnedSession, nowMs: promptNowMs })
        : isMainGroupMemberMention
          ? buildMainGroupUserMentionPrompt({
              targetTaskId: taskId,
              targetSessionId: cleanPinnedSession,
              messages: unread,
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
                messages: unread,
                skippedBackgroundCount: selectedProjectSkippedBackgroundCount,
                hasEarlierHistory: selectedProjectHasEarlierHistory,
                nowMs: promptNowMs,
              })
            : buildDmWakeupPrompt({
                channelId: selectedChannelId,
                targetTaskId: taskId,
                targetSessionId: cleanPinnedSession,
                messages: unread,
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
        if (task) {
          void tasksService
            .bindSession(taskId, {
              provider: boundProvider,
              id: cleanBoundId,
            })
            .catch((error: unknown) => {
              console.warn(`[WARN] GroupChat failed to persist bound session for ${taskId}:`, error);
            });
        }
        if (cleanAgentId) {
          const updatedAgent = safeUpdateAgentSession(cleanAgentId, cleanBoundId, boundProvider);
          groupChatService.bindAgentSessionInProjectChannels?.({
            agentId: cleanAgentId,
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
      const result = dispatchPty({
        taskId,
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

      if (result.sessionId && (!boundSession || isUnboundAgentLaunch)) {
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
        groupChatService.repository.setCursor(cursorReaderId, maxMessageId, selectedChannelId);
        const remainingUnread = filterOutSelfMessages(
          groupChatService.repository.listUnreadForReader(readerId, {
            channelId: selectedChannelId,
            excludeSenderTypes: !cleanPinnedSession && !cleanAgentId && taskId === OWNER_TASK_ID ? ['owner'] : [],
            excludeSenderTaskId: cleanPinnedSession || cleanAgentId ? null : taskId,
            limit: 1,
          }),
        );
        if (remainingUnread.length > 0) {
          markChannelPending(wakeKey, selectedChannelId);
        } else {
          clearChannelPending(wakeKey, selectedChannelId);
        }
      }

      const effectiveDispatchedSessionId = result.sessionId || targetSessionId;
      activeDeliveryConfirmation = scheduleDeliveryConfirmation({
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
          mentions: [OWNER_DISPLAY_NAME],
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
        pushMatching(listTaskPtySnapshots(cleanProjectId, task.sessions));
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
      ? task.sessions.find(
          (session) =>
            session.id.toLowerCase() === pinnedSessionId.toLowerCase()
            && isDispatchProvider(session.provider),
        )
      : undefined;
    const agentDefaultProvider = isDispatchProvider(agentRecord?.provider) ? agentRecord.provider : null;
    const targetProvider: DispatchProvider =
      idleLiveSnapshot && isDispatchProvider(idleLiveSnapshot.provider)
        ? idleLiveSnapshot.provider
        : boundSession && isDispatchProvider(boundSession.provider)
          ? boundSession.provider
          : agentDefaultProvider ?? 'agy';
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
      void tasksService
        .bindSession(cleanProjectId, {
          provider: boundProvider,
          id: cleanBoundId,
        })
        .catch((error: unknown) => {
          console.warn(`[WARN] GroupChat onboarding failed to bind session for ${cleanProjectId}:`, error);
        });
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
    if (result.sessionId && (isUnboundAgentLaunch || !boundSession)) {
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

    // Never self-wake `_friday` / `friday-(high|medium|fast)` coordinator sessions or the pinned `_friday` task.
    // Project-derived member IDs like `friday-desktop-056fdd` or `friday-group-chat-a06f1a` are NOT coordinators!
    if (
      cleanProjectId === OWNER_TASK_ID
      || isCoordinatorAgentId(cleanAgentId, {
        role: onboardingAgentRecord?.role,
        nodeId: normalizedNodeId,
      })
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
      const channel = groupChatService.repository.getChannelById(cleanChannelId);
      const remoteParticipant = channel?.participants.find(
        (p) => p.nodeId === normalizedNodeId && p.agentId?.trim() === cleanAgentId,
      );
      const mentionTargets = [cleanAgentId];
      if (remoteParticipant?.sessionId?.trim()) {
        mentionTargets.push(remoteParticipant.sessionId.trim());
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
    notifyDeliveryConfirmationLifecycle(event);
    const previous = trackedPtys.get(event.ptyKey);
    const turnStartedAt = previous?.turnStartedAt ?? event.lastDispatchedAt;

    if (event.type === 'exit') {
      trackedPtys.delete(event.ptyKey);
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
        notifyDeliveryConfirmationMessageCreated(message);
        const channelId = message.channelId || MAIN_GROUP_CHANNEL_ID;

        // 1. Main group:
        //    - Non-user messages ONLY wake `_friday` (never ordinary worker members, never on downstream).
        //    - Human operator (`senderType === 'user'`) may `@星期五` AND/OR `@` any specific local/remote
        //      member (via memberId, session:..., sessionId, taskId, sessionLabel, taskTitle) to wake them precisely.
        if (channelId === MAIN_GROUP_CHANNEL_ID) {
          if (message.senderType === 'user') {
            void resolveMainGroupUserMentionTargets({
              message,
              origin: meta.origin,
              assignedNodeIdOnHub: groupChatService.getAssignedNodeIdOnHub(),
              listLocalMembers: (opts) => groupChatService.listLocalMembers(opts),
              listLocalAgents: () => {
                try {
                  return agentsRepository.listAgents?.({ includeArchived: false }) ?? [];
                } catch {
                  return [];
                }
              },
            })
              .then((targets) => {
                let hasPinnedOwnerTarget = false;
                for (const target of targets) {
                  if (target.taskId === OWNER_TASK_ID && target.sessionId) {
                    hasPinnedOwnerTarget = true;
                  }
                  const wakeKey = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
                  let idSet = pendingMainGroupMentionIds.get(wakeKey);
                  if (!idSet) {
                    idSet = new Set<number>();
                    pendingMainGroupMentionIds.set(wakeKey, idSet);
                  }
                  idSet.add(message.id);
                  scheduleTargetWakeup(target, MAIN_GROUP_CHANNEL_ID);
                }
                // Only fall back to generic owner wakeup when no specific `_friday` session was targeted,
                // preventing double wakeup for messages like `@星期五-high`.
                if (!hasPinnedOwnerTarget && meta.origin !== 'downstream' && shouldWakeGroupOwner(message)) {
                  scheduleTargetWakeup({ taskId: OWNER_TASK_ID }, MAIN_GROUP_CHANNEL_ID);
                }
              })
              .catch((error: unknown) => {
                console.warn('[WARN] GroupChat failed to resolve main-group user @mention targets:', error);
                if (meta.origin !== 'downstream' && shouldWakeGroupOwner(message)) {
                  scheduleTargetWakeup({ taskId: OWNER_TASK_ID }, MAIN_GROUP_CHANNEL_ID);
                }
              });
          } else if (meta.origin !== 'downstream' && shouldWakeGroupOwner(message)) {
            scheduleTargetWakeup({ taskId: OWNER_TASK_ID }, MAIN_GROUP_CHANNEL_ID);
          }
          return;
        }

        // 2. Project-scoped group chat (`project:<nodeId>:<taskId>`):
        //    routes boss @mentions (or default PM when unmentioned) and member pings with anti-self & anti-loop guards.
        if (isProjectGroupChannelId(channelId)) {
          // Always prefer the freshest channel participants from SQLite so kicked/unbound members never receive new messages.
          const channel = groupChatService.repository.getChannelById(channelId) ?? meta.channel;
          if (!channel) return;

          if (message.senderType === 'user' || message.senderType === 'owner') {
            dmHopStates.delete(channel.id);
          }

          const targets = resolveProjectGroupWakeTargets({
            message,
            channel,
            origin: meta.origin,
            assignedNodeIdOnHub: groupChatService.getAssignedNodeIdOnHub(),
            targetNodeId: meta.targetNodeId,
            resolveAgentSessionId: (agentId) => safeGetAgent(agentId)?.sessionId ?? null,
            hasLocalAgent: (agentId) => Boolean(safeGetAgent(agentId)),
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
                    mentions: [OWNER_DISPLAY_NAME],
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
    for (const conf of [...pendingDeliveryConfirmations.values()]) {
      completeDeliveryConfirmation(conf);
    }
    pendingDeliveryConfirmations.clear();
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

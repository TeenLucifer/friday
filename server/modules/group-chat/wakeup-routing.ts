import type { WorkbenchAgentsRepository } from '@/modules/database/index.js';
import {
  buildAgentParticipantKey,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  isCoordinatorAgentId,
  isProjectGroupChannelId,
  isSameParticipantNode,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  resolveProjectChannelRef,
  USER_PARTICIPANT_KEY,
} from '@/modules/group-chat/channel-addressing.js';
import type { GroupChatService } from '@/modules/group-chat/group-chat.service.js';
import {
  isMainGroupNodeOwnedLocally,
  messageMentionsLocalOwner,
  parseStructuredMention,
  type ParsedStructuredMention,
} from '@/modules/group-chat/mention-parser.js';
import { LOCAL_NODE_ID } from '@/modules/nodes/index.js';
import type {
  GroupChannelParticipant,
  GroupChannelRecord,
  GroupMessageRecord,
} from '@/shared/types.js';

export { isSameParticipantNode };

export const WAKE_TARGET_SEP = '::';
const WAKE_AGENT_PREFIX = 'agent:';

export type DmWakeTarget = {
  taskId: string;
  sessionId?: string;
  agentId?: string;
};

export type WakeupRoutingAgentRecord = Pick<
  NonNullable<ReturnType<WorkbenchAgentsRepository['getAgent']>>,
  'id' | 'name' | 'role' | 'sessionId'
>;

export function buildWakeTargetKey(
  taskId: string,
  sessionId?: string | null,
  agentId?: string | null,
): string {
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

export function parseWakeTargetKey(wakeKey: string): DmWakeTarget {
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

export function getReaderIdForTarget(taskId: string, pinnedSessionId?: string, agentId?: string): string {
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
 * Returns true when an incoming main-group message should wake THIS machine's coordinator (`_friday`).
 * - Pure peer-node anti-collision rule: unmentioned main-group messages NEVER auto-wake any Friday.
 * - `system_fallback` crash/loop alerts wake ONLY the local node's coordinator (`origin === 'local'`).
 * - Any other message wakes THIS node's coordinator ONLY when `message.mentions` explicitly contains
 *   a structured mention targeting this node's coordinator (`messageMentionsLocalOwner`).
 */
export function shouldWakeGroupOwner(
  message: GroupMessageRecord,
  options?: {
    origin?: 'local' | 'upstream' | 'downstream';
    assignedNodeIdOnHub?: string | null;
    localCoordinatorAgentIds?: ReadonlySet<string> | ReadonlyArray<string>;
    mentionsNormalizedToLocal?: boolean;
  },
): boolean {
  if (message.channelId && message.channelId !== MAIN_GROUP_CHANNEL_ID) return false;
  const origin = options?.origin ?? 'local';
  if (message.kind === 'system_fallback') {
    return origin === 'local';
  }
  if (origin === 'local' && message.senderType === 'owner') {
    return false;
  }
  return messageMentionsLocalOwner(message, options);
}

/** Returns true when a channel participant represents a node's coordinator (`总控` / `_friday`). */
export function isOwnerParticipant(participant: GroupChannelParticipant): boolean {
  return participant.kind === 'owner' || participant.taskId === OWNER_TASK_ID;
}

export function isAgentToAgentDm(channel: GroupChannelRecord): boolean {
  if (channel.kind !== 'dm') return false;
  if (channel.participants.length < 2) return false;
  if (channel.participants.some((participant) => isOwnerParticipant(participant))) return false;
  return channel.participants.every((participant) => participant.kind === 'task' || participant.kind === 'session');
}

type MentionPerspectiveContext = {
  origin: 'local' | 'upstream' | 'downstream';
  assignedNodeIdOnHub: string | null;
  channelIsNodeLocalPerspective: boolean;
  messageNodeId?: string | null;
  mentionsNormalizedToLocal?: boolean;
};

/**
 * Normalizes a structured mention's `nodeId` into the channel's participant namespace so
 * `'local'` on Hub never falsely collides with `'local'` on a paired Node (and vice versa).
 */
function resolveMentionNodeInChannelPerspective(
  mentionNodeId: string,
  ctx: MentionPerspectiveContext,
): string {
  const target = mentionNodeId.trim().toLowerCase();
  const assigned = ctx.assignedNodeIdOnHub?.trim() || '';
  const assignedLower = assigned.toLowerCase();

  if (ctx.mentionsNormalizedToLocal) {
    if (ctx.channelIsNodeLocalPerspective) {
      if (target === LOCAL_NODE_ID || (assignedLower && target === assignedLower)) {
        return LOCAL_NODE_ID;
      }
      return mentionNodeId.trim();
    }
    if (target === LOCAL_NODE_ID || (assignedLower && target === assignedLower)) {
      return assigned || LOCAL_NODE_ID;
    }
    if (target === 'hub') {
      return LOCAL_NODE_ID;
    }
    return mentionNodeId.trim();
  }

  if (ctx.origin === 'downstream') {
    // Downstream messages arrive from Hub where `'local'` / `'hub'` denote Hub and `assigned` denotes THIS node.
    if (ctx.channelIsNodeLocalPerspective) {
      if (target === LOCAL_NODE_ID || target === 'hub') return 'hub';
      if (assignedLower && target === assignedLower) return LOCAL_NODE_ID;
      return mentionNodeId.trim();
    }
    if (target === 'hub') return LOCAL_NODE_ID;
    return mentionNodeId.trim();
  }

  if (ctx.origin === 'upstream') {
    // Upstream messages arrive on Hub from a remote node (`messageNodeId`), where `'hub'` denotes Hub (`'local'`)
    // and `'local'` denotes the sending remote node (`messageNodeId`).
    if (target === 'hub') return LOCAL_NODE_ID;
    if (target === LOCAL_NODE_ID) {
      const senderRemote = ctx.messageNodeId?.trim();
      return senderRemote && senderRemote !== LOCAL_NODE_ID ? senderRemote : LOCAL_NODE_ID;
    }
    return mentionNodeId.trim();
  }

  // `origin === 'local'`:
  if (assigned) {
    if (ctx.channelIsNodeLocalPerspective) {
      if (target === LOCAL_NODE_ID || target === assignedLower) return LOCAL_NODE_ID;
      if (target === 'hub') return 'hub';
      return mentionNodeId.trim();
    }
    // Channel in Hub perspective (e.g. cross-node DM where self uses `assigned` and Hub uses `'local'`).
    if (target === LOCAL_NODE_ID || target === assignedLower) return assigned;
    if (target === 'hub') return LOCAL_NODE_ID;
    return mentionNodeId.trim();
  }

  if (target === 'hub') return LOCAL_NODE_ID;
  return mentionNodeId.trim();
}

function participantMatchesStructuredMention(
  participant: GroupChannelParticipant,
  parsed: Exclude<ParsedStructuredMention, { kind: 'all' } | { kind: 'user' }>,
  ctx: MentionPerspectiveContext,
): boolean {
  const effectiveMentionNode = resolveMentionNodeInChannelPerspective(parsed.nodeId, ctx).toLowerCase();
  const participantNode = (participant.nodeId?.trim() || LOCAL_NODE_ID).toLowerCase();
  const assignedLower = ctx.assignedNodeIdOnHub?.trim().toLowerCase() || '';
  const nodeMatches = effectiveMentionNode === participantNode
    || (ctx.channelIsNodeLocalPerspective
      && effectiveMentionNode === LOCAL_NODE_ID
      && Boolean(assignedLower)
      && participantNode === assignedLower);
  if (!nodeMatches) {
    return false;
  }

  if (parsed.kind === 'agent') {
    if (participant.agentId?.trim().toLowerCase() === parsed.agentId.toLowerCase()) {
      return true;
    }
    // Coordinator fallback when participant has no `agentId` stored (e.g. legacy `task:<node>:_friday`).
    if (
      parsed.agentId === OWNER_TASK_ID
      && !participant.agentId
      && isOwnerParticipant(participant)
    ) {
      return true;
    }
    return false;
  }

  if (parsed.kind === 'session') {
    if (!participant.taskId || participant.taskId.toLowerCase() !== parsed.taskId.toLowerCase()) {
      return false;
    }
    if (participant.sessionId) {
      return participant.sessionId.toLowerCase() === parsed.sessionId.toLowerCase();
    }
    return false;
  }

  // `parsed.kind === 'task'`:
  return Boolean(
    participant.taskId && participant.taskId.toLowerCase() === parsed.taskId.toLowerCase(),
  );
}

/**
 * Resolves the local wake target(s) (`{ taskId, sessionId?, agentId? }`) for a newly persisted DM message.
 * Strictly forbids self-wakeup (allowing parallel sessions under the same task and peer Fridays across nodes
 * to DM each other), pins exact `sessionId` for session-level participants, and uses pure structured mentions
 * when a human user interjects in a two-agent DM.
 */
export function resolveDmWakeTargets(options: {
  message: GroupMessageRecord;
  channel: GroupChannelRecord;
  origin: 'local' | 'upstream' | 'downstream';
  assignedNodeIdOnHub: string | null;
  targetNodeId?: string;
  targetSessionId?: string;
  mentionsNormalizedToLocal?: boolean;
  /** Optional authoritative agent -> live sessionId resolver (`null` = agent currently sessionless, `undefined` = unknown). */
  resolveAgentSessionId?: (agentId: string) => string | null | undefined;
}): DmWakeTarget[] {
  const {
    message,
    channel,
    origin,
    assignedNodeIdOnHub,
    targetNodeId,
    targetSessionId,
    mentionsNormalizedToLocal,
    resolveAgentSessionId,
  } = options;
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

  const channelIsNodeLocalPerspective = Boolean(
    (assignedNodeIdOnHub
      && (localNodeIdInChannel === LOCAL_NODE_ID
        || channel.participants.some((p) => p.kind !== 'user' && p.nodeId === 'hub')))
    || (mentionsNormalizedToLocal
      && channel.participants.some((p) => p.kind !== 'user' && p.nodeId === LOCAL_NODE_ID)),
  );

  const senderKeys = new Set<string>();
  const senderAgentIdClean = message.agentId?.trim() || '';
  const resolveRemoteSenderNodeInChannel = (): string => {
    if (origin === 'local') return localNodeIdInChannel;
    if (origin === 'downstream') {
      if (mentionsNormalizedToLocal && message.nodeId?.trim()) {
        return message.nodeId.trim();
      }
      return channelIsNodeLocalPerspective ? 'hub' : LOCAL_NODE_ID;
    }
    return message.nodeId?.trim() || LOCAL_NODE_ID;
  };
  if (message.senderType === 'user') {
    senderKeys.add(USER_PARTICIPANT_KEY);
  } else if (message.senderType === 'owner') {
    const senderNodeInChannel = resolveRemoteSenderNodeInChannel();
    if (senderAgentIdClean) {
      senderKeys.add(buildAgentParticipantKey(senderNodeInChannel, senderAgentIdClean));
    }
    if (message.sessionId) {
      senderKeys.add(buildSessionParticipantKey(senderNodeInChannel, OWNER_TASK_ID, message.sessionId));
    } else {
      senderKeys.add(buildTaskParticipantKey(senderNodeInChannel, OWNER_TASK_ID));
    }
    for (const p of channel.participants) {
      if (p.nodeId !== senderNodeInChannel) continue;
      if (senderAgentIdClean && p.agentId?.trim().toLowerCase() === senderAgentIdClean.toLowerCase()) {
        senderKeys.add(p.key);
        continue;
      }
      if (!isOwnerParticipant(p)) continue;
      if (message.sessionId && p.sessionId && p.sessionId.toLowerCase() !== message.sessionId.toLowerCase()) {
        continue;
      }
      senderKeys.add(p.key);
    }
  } else if (message.taskId || senderAgentIdClean) {
    const senderNodeInChannel = resolveRemoteSenderNodeInChannel();
    if (senderAgentIdClean) {
      senderKeys.add(buildAgentParticipantKey(senderNodeInChannel, senderAgentIdClean));
    }
    if (message.taskId) {
      if (message.sessionId) {
        senderKeys.add(buildSessionParticipantKey(senderNodeInChannel, message.taskId, message.sessionId));
      } else {
        senderKeys.add(buildTaskParticipantKey(senderNodeInChannel, message.taskId));
      }
      senderKeys.add(buildAgentParticipantKey(senderNodeInChannel, message.taskId));
    }
    for (const p of channel.participants) {
      if (p.kind === 'user' || p.nodeId !== senderNodeInChannel) continue;
      if (senderAgentIdClean && p.agentId?.trim().toLowerCase() === senderAgentIdClean.toLowerCase()) {
        senderKeys.add(p.key);
      } else if (message.sessionId && p.sessionId && p.sessionId.toLowerCase() === message.sessionId.toLowerCase()) {
        senderKeys.add(p.key);
      }
    }
  }

  const allAgentParticipants = channel.participants.filter(
    (participant): participant is GroupChannelParticipant =>
      participant.kind !== 'user'
      && Boolean(participant.taskId?.trim() || participant.agentId?.trim()),
  );

  // When a user interjects in a two-agent DM and passes explicit structured mentions targeting
  // one participant, wake only the mentioned participant(s); otherwise wake all local agent participants.
  let allowedKeys: Set<string> | null = null;
  if (message.senderType === 'user' && allAgentParticipants.length >= 2) {
    const structuredTargets = message.mentions
      .map(parseStructuredMention)
      .filter(
        (m): m is Exclude<ParsedStructuredMention, { kind: 'all' } | { kind: 'user' }> =>
          m !== null && m.kind !== 'all' && m.kind !== 'user',
      );
    if (structuredTargets.length > 0) {
      const mentionCtx: MentionPerspectiveContext = {
        origin,
        assignedNodeIdOnHub,
        channelIsNodeLocalPerspective,
        messageNodeId: message.nodeId,
        mentionsNormalizedToLocal,
      };
      const explicitlyMentioned = allAgentParticipants.filter((p) =>
        structuredTargets.some((parsed) => participantMatchesStructuredMention(p, parsed, mentionCtx)),
      );
      if (explicitlyMentioned.length > 0) {
        allowedKeys = new Set(explicitlyMentioned.map((p) => p.key));
      }
    }
  }

  const targets: DmWakeTarget[] = [];
  const seen = new Set<string>();
  const pinnedDownstreamSession = origin === 'downstream' ? targetSessionId?.trim() || undefined : undefined;

  for (const participant of allAgentParticipants) {
    if (participant.nodeId !== localNodeIdInChannel) continue;
    if (senderKeys.has(participant.key)) continue;

    const participantAgentId = participant.agentId?.trim() || undefined;
    const effectiveTaskId =
      participant.taskId?.trim()
      || (participant.kind === 'owner' ? OWNER_TASK_ID : participantAgentId || '');
    if (!effectiveTaskId) continue;

    let participantSessionId: string | undefined;
    if (participant.key.startsWith('agent:') && participantAgentId && resolveAgentSessionId) {
      const liveAgentSession = resolveAgentSessionId(participantAgentId);
      if (liveAgentSession !== undefined) {
        participantSessionId = liveAgentSession?.trim() || undefined;
      } else {
        participantSessionId = participant.sessionId?.trim() || undefined;
      }
    } else {
      participantSessionId =
        participant.sessionId?.trim()
        || (participant.kind === 'session' ? pinnedDownstreamSession : undefined);
    }

    if (
      origin === 'local'
      && senderAgentIdClean
      && participantAgentId
      && senderAgentIdClean.toLowerCase() === participantAgentId.toLowerCase()
    ) {
      continue;
    }

    if (origin === 'local' && message.taskId && effectiveTaskId === message.taskId) {
      // For session-level or agent-scoped participants under the same task, ONLY exclude the exact
      // sender sessionId so sibling parallel sessions / distinct project members can DM cleanly.
      if (participantSessionId) {
        if (!message.sessionId || message.sessionId === participantSessionId) continue;
      } else if (!participantAgentId) {
        continue;
      }
    }

    if (allowedKeys && !allowedKeys.has(participant.key)) continue;

    const dedupeKey = buildWakeTargetKey(effectiveTaskId, participantSessionId, participantAgentId);
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      targets.push({
        taskId: effectiveTaskId,
        ...(participantSessionId ? { sessionId: participantSessionId } : {}),
        ...(participantAgentId ? { agentId: participantAgentId } : {}),
      });
    }
  }

  return targets;
}

/** Returns true when `(taskId, sessionId, agentId)` still belongs to a project group channel's active participants. */
export function isTargetStillInProjectChannel(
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
 * Resolves local wake target(s) for a project-scoped group chat (`project:<uuid>`):
 * - Pure structured mentions ONLY (`message.mentions`); body `@name` text NEVER triggers wakeups.
 * - `mentions` containing `'all'` wakes all non-sender local participants.
 * - Explicit structured mentions (`agent:...`, `session:...`, `task:...`, `<nodeId>:<taskId>:<sessionId>`)
 *   wake ONLY those matched local participants.
 * - Completely unmentioned non-PM/non-owner messages default to waking the project's `pm`
 *   (falling back to the project owning node's coordinator, then any coordinator participant in the channel).
 * - Strictly forbids self-wakeup and keeps unmentioned PM/owner replies silent to prevent loops.
 */
export function resolveProjectGroupWakeTargets(options: {
  message: GroupMessageRecord;
  channel: GroupChannelRecord;
  origin: 'local' | 'upstream' | 'downstream';
  assignedNodeIdOnHub: string | null;
  selfNodeAliases?: ReadonlySet<string> | ReadonlyArray<string> | null;
  targetNodeId?: string;
  mentionsNormalizedToLocal?: boolean;
  resolveAgentSessionId?: (agentId: string) => string | null | undefined;
  hasLocalAgent?: (agentId: string) => boolean;
}): DmWakeTarget[] {
  const {
    message,
    channel,
    origin,
    assignedNodeIdOnHub,
    selfNodeAliases,
    targetNodeId,
    mentionsNormalizedToLocal,
    resolveAgentSessionId,
    hasLocalAgent,
  } = options;
  if (!isProjectGroupChannelId(channel.id)) return [];
  if (channel.projectStatus === 'archived') return [];
  if (message.senderType === 'system') return [];

  const normalizedTargetNodeId = targetNodeId?.trim() || '';
  const normalizedAssignedNodeId = assignedNodeIdOnHub?.trim() || '';
  const channelIsNodeLocalPerspective =
    normalizedTargetNodeId === LOCAL_NODE_ID
    || channel.projectNodeId === LOCAL_NODE_ID
    || channel.projectNodeId === 'hub'
    || channel.participants.some((p) => p.kind !== 'user' && p.nodeId === 'hub')
    || (Boolean(mentionsNormalizedToLocal)
      && channel.participants.some((p) => p.kind !== 'user' && p.nodeId === LOCAL_NODE_ID));

  const allowedNodeIds = new Set<string>();
  const addSelfAliases = () => {
    if (!selfNodeAliases) return;
    for (const alias of selfNodeAliases) {
      const trimmed = alias.trim();
      if (trimmed) allowedNodeIds.add(trimmed);
    }
  };
  if (origin === 'downstream') {
    if (normalizedTargetNodeId) {
      allowedNodeIds.add(normalizedTargetNodeId);
    }
    if (normalizedAssignedNodeId) {
      allowedNodeIds.add(normalizedAssignedNodeId);
    }
    addSelfAliases();
    if (channelIsNodeLocalPerspective) {
      allowedNodeIds.add(LOCAL_NODE_ID);
    }
  } else {
    allowedNodeIds.add(LOCAL_NODE_ID);
    if (normalizedAssignedNodeId) {
      allowedNodeIds.add(normalizedAssignedNodeId);
    }
    addSelfAliases();
  }
  if (allowedNodeIds.size === 0 && !hasLocalAgent) return [];

  const allAgentParticipants = channel.participants.filter(
    (participant): participant is GroupChannelParticipant & { taskId: string } =>
      participant.kind !== 'user' && typeof participant.taskId === 'string' && participant.taskId.trim().length > 0,
  );
  if (allAgentParticipants.length === 0) return [];

  const senderNodeInChannel = origin === 'local'
    ? (channelIsNodeLocalPerspective ? LOCAL_NODE_ID : (normalizedAssignedNodeId || LOCAL_NODE_ID))
    : (origin === 'downstream'
        ? (mentionsNormalizedToLocal && message.nodeId?.trim()
            ? message.nodeId.trim()
            : (channelIsNodeLocalPerspective ? 'hub' : LOCAL_NODE_ID))
        : (message.nodeId?.trim() || LOCAL_NODE_ID));

  const isSenderParticipant = (participant: GroupChannelParticipant & { taskId: string }): boolean => {
    if (message.senderType === 'user') return false;
    if (message.sessionId && participant.sessionId) {
      return participant.sessionId.toLowerCase() === message.sessionId.toLowerCase();
    }
    // A sessioned message cannot belong to a different, sessionless agent sharing the same project `taskId`.
    if (message.sessionId && !participant.sessionId && participant.agentId) {
      return false;
    }
    const sameSenderNode = (participant.nodeId?.trim() || LOCAL_NODE_ID).toLowerCase() === senderNodeInChannel.toLowerCase();
    if (!sameSenderNode) {
      return false;
    }
    if (message.taskId && participant.taskId === message.taskId && !participant.sessionId) {
      return !message.sessionId;
    }
    if (message.senderType === 'owner' && isOwnerParticipant(participant) && !message.sessionId) {
      return true;
    }
    return false;
  };

  const parsedMentions = Array.isArray(message.mentions)
    ? message.mentions
      .map(parseStructuredMention)
      .filter((m): m is ParsedStructuredMention => m !== null)
    : [];

  const hasAllMention = parsedMentions.some((m) => m.kind === 'all');
  const targetMentions = parsedMentions.filter(
    (m): m is Exclude<ParsedStructuredMention, { kind: 'all' } | { kind: 'user' }> =>
      m.kind !== 'all' && m.kind !== 'user',
  );
  const hasUserOnlyMention = !hasAllMention && targetMentions.length === 0 && parsedMentions.some((m) => m.kind === 'user');
  const hasAnyStructuredMention = hasAllMention || targetMentions.length > 0 || hasUserOnlyMention;

  const mentionCtx: MentionPerspectiveContext = {
    origin,
    assignedNodeIdOnHub,
    channelIsNodeLocalPerspective,
    messageNodeId: message.nodeId,
    mentionsNormalizedToLocal,
  };

  let selectedParticipants: Array<GroupChannelParticipant & { taskId: string }> = [];
  if (hasAllMention) {
    selectedParticipants = allAgentParticipants.filter((participant) => !isSenderParticipant(participant));
  } else if (targetMentions.length > 0) {
    selectedParticipants = allAgentParticipants.filter(
      (participant) =>
        !isSenderParticipant(participant)
        && targetMentions.some((parsed) => participantMatchesStructuredMention(participant, parsed, mentionCtx)),
    );
  }

  if (selectedParticipants.length === 0) {
    // If the message explicitly carried structured mentions (e.g. a remote teammate or `user:local`),
    // never fall back to waking PM.
    if (hasAnyStructuredMention) {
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
      const ownerParticipants = allAgentParticipants.filter(
        (participant) => !isSenderParticipant(participant) && isOwnerParticipant(participant),
      );
      const projectRef = resolveProjectChannelRef(channel);
      const owningNodeOwners = projectRef
        ? ownerParticipants.filter((p) =>
            (p.nodeId?.trim() || LOCAL_NODE_ID).toLowerCase() === projectRef.projectNodeId.trim().toLowerCase(),
          )
        : [];
      selectedParticipants = owningNodeOwners.length > 0 ? owningNodeOwners : ownerParticipants;
    }
  }

  const isParticipantOwnedLocally = (participant: GroupChannelParticipant & { taskId: string }): boolean => {
    const pNodeId = participant.nodeId?.trim() || '';
    const agentId = participant.agentId?.trim() || '';
    if (pNodeId && allowedNodeIds.has(pNodeId)) {
      return true;
    }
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
    const sessionId = participantSession || latestAgentSession;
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
 * passes structured mention IDs in `message.mentions` inside the Main Group (`channelId === 'group'`).
 *
 * - Pure structured mentions ONLY (`agent:...`, `session:...`, `task:...`, `<nodeId>:<taskId>:<sessionId>`).
 * - `all` and `user:local` and legacy bare names are ignored (unmentioned messages wake NOBODY).
 * - Enforces strict cross-node Main Group ownership (`isMainGroupNodeOwnedLocally`) so Hub's `local`
 *   NEVER wakes a paired Node and a paired Node's `local` NEVER wakes Hub.
 * - Peer-equal coordinators: both sessioned and sessionless local coordinators (`总控`) are resolved cleanly.
 */
export async function resolveMainGroupUserMentionTargets(options: {
  message: GroupMessageRecord;
  origin: 'local' | 'upstream' | 'downstream';
  assignedNodeIdOnHub: string | null;
  mentionsNormalizedToLocal?: boolean;
  listLocalMembers: GroupChatService['listLocalMembers'];
  listLocalAgents?: () => WakeupRoutingAgentRecord[];
}): Promise<DmWakeTarget[]> {
  const {
    message,
    origin,
    assignedNodeIdOnHub,
    mentionsNormalizedToLocal,
    listLocalMembers,
    listLocalAgents,
  } = options;
  if ((message.channelId || MAIN_GROUP_CHANNEL_ID) !== MAIN_GROUP_CHANNEL_ID) return [];
  if (message.senderType !== 'user') return [];

  const parsedMentions = Array.isArray(message.mentions)
    ? message.mentions
      .map(parseStructuredMention)
      .filter(
        (m): m is Exclude<ParsedStructuredMention, { kind: 'all' } | { kind: 'user' }> =>
          m !== null && m.kind !== 'all' && m.kind !== 'user',
      )
    : [];
  if (parsedMentions.length === 0) return [];

  let localSnapshot: Awaited<ReturnType<GroupChatService['listLocalMembers']>> | null = null;
  const ensureLocalSnapshot = async () => {
    if (!localSnapshot) {
      localSnapshot = await listLocalMembers({ includeDone: false });
    }
    return localSnapshot;
  };
  let cachedLocalAgents: WakeupRoutingAgentRecord[] | null = null;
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
    agent: WakeupRoutingAgentRecord,
  ): Promise<DmWakeTarget> => {
    const isCoord = isCoordinatorAgentId(agent.id, { role: agent.role, nodeId: LOCAL_NODE_ID });
    const sessionId = agent.sessionId?.trim() || undefined;
    if (isCoord) {
      return {
        taskId: OWNER_TASK_ID,
        ...(sessionId ? { sessionId } : {}),
        agentId: agent.id,
      };
    }
    if (sessionId) {
      const snapshot = await ensureLocalSnapshot();
      const matchedMember = snapshot.members.find(
        (m) => m.sessionId?.trim().toLowerCase() === sessionId.toLowerCase(),
      );
      if (matchedMember) {
        return {
          taskId: matchedMember.taskId,
          sessionId: matchedMember.sessionId ?? sessionId,
          agentId: agent.id,
        };
      }
    }
    return { taskId: agent.id, ...(sessionId ? { sessionId } : {}), agentId: agent.id };
  };

  for (const parsed of parsedMentions) {
    if (!isMainGroupNodeOwnedLocally(parsed.nodeId, origin, assignedNodeIdOnHub, { mentionsNormalizedToLocal })) {
      continue;
    }

    if (parsed.kind === 'agent') {
      const matchedAgent = ensureLocalAgents().find(
        (a) => a.id.trim().toLowerCase() === parsed.agentId.toLowerCase(),
      );
      if (matchedAgent) {
        addTarget(await resolveTargetForLocalAgent(matchedAgent));
        continue;
      }
      if (parsed.agentId === OWNER_TASK_ID) {
        addTarget({ taskId: OWNER_TASK_ID, agentId: OWNER_TASK_ID });
        continue;
      }
      const snapshot = await ensureLocalSnapshot();
      const matchedMember = snapshot.members.find(
        (m) =>
          m.agentId?.trim().toLowerCase() === parsed.agentId.toLowerCase()
          || m.taskId.toLowerCase() === parsed.agentId.toLowerCase(),
      );
      if (matchedMember) {
        addTarget({
          taskId: matchedMember.taskId,
          ...(matchedMember.sessionId ? { sessionId: matchedMember.sessionId } : {}),
          agentId: parsed.agentId,
        });
      } else {
        addTarget({ taskId: parsed.agentId, agentId: parsed.agentId });
      }
      continue;
    }

    if (parsed.kind === 'session') {
      const matchedAgent = ensureLocalAgents().find(
        (a) => a.sessionId?.trim().toLowerCase() === parsed.sessionId.toLowerCase(),
      );
      addTarget({
        taskId: parsed.taskId,
        sessionId: parsed.sessionId,
        ...(matchedAgent ? { agentId: matchedAgent.id } : {}),
      });
      continue;
    }

    // `parsed.kind === 'task'`:
    if (parsed.taskId === OWNER_TASK_ID) {
      const coords = ensureLocalAgents().filter((a) =>
        isCoordinatorAgentId(a.id, { role: a.role, nodeId: LOCAL_NODE_ID }),
      );
      const preferredCoord = coords.find((a) => a.id === OWNER_TASK_ID || a.id.endsWith('-high')) ?? coords[0];
      if (preferredCoord) {
        addTarget(await resolveTargetForLocalAgent(preferredCoord));
      } else {
        addTarget({ taskId: OWNER_TASK_ID });
      }
    } else {
      addTarget({ taskId: parsed.taskId });
    }
  }

  // If a task already has explicit session-level or agent-level targets matched, don't emit a redundant task-level target.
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

/**
 * Resolves local coordinator wake target(s) for non-user Main Group messages (`member`, `owner`, `system`)
 * ONLY when `message.mentions` explicitly targets THIS machine's coordinator via structured ID.
 * Never wakes ordinary worker agents and strictly guards against self-wakeup.
 */
export function resolveMainGroupOwnerMentionTargets(options: {
  message: GroupMessageRecord;
  origin: 'local' | 'upstream' | 'downstream';
  assignedNodeIdOnHub: string | null;
  mentionsNormalizedToLocal?: boolean;
  listLocalAgents?: () => WakeupRoutingAgentRecord[];
}): DmWakeTarget[] {
  const { message, origin, assignedNodeIdOnHub, mentionsNormalizedToLocal, listLocalAgents } = options;
  if ((message.channelId || MAIN_GROUP_CHANNEL_ID) !== MAIN_GROUP_CHANNEL_ID) return [];
  if (message.senderType === 'user') return [];

  const parsedMentions = Array.isArray(message.mentions)
    ? message.mentions
      .map(parseStructuredMention)
      .filter(
        (m): m is Exclude<ParsedStructuredMention, { kind: 'all' } | { kind: 'user' }> =>
          m !== null && m.kind !== 'all' && m.kind !== 'user',
      )
    : [];
  if (parsedMentions.length === 0) return [];

  let localAgents: WakeupRoutingAgentRecord[] = [];
  try {
    localAgents = listLocalAgents ? listLocalAgents() : [];
  } catch {
    localAgents = [];
  }
  const localCoords = localAgents.filter((a) =>
    isCoordinatorAgentId(a.id, { role: a.role, nodeId: LOCAL_NODE_ID }),
  );
  const senderSessionLower = origin === 'local' && message.senderType === 'owner'
    ? message.sessionId?.trim().toLowerCase() || ''
    : '';
  const isSelfSessionlessLocalOwner =
    origin === 'local' && message.senderType === 'owner' && !senderSessionLower;

  const targets: DmWakeTarget[] = [];
  const seen = new Set<string>();
  const pushTarget = (target: DmWakeTarget) => {
    if (isSelfSessionlessLocalOwner) return;
    if (
      senderSessionLower
      && target.sessionId
      && target.sessionId.toLowerCase() === senderSessionLower
    ) {
      return;
    }
    const key = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(target);
    }
  };

  for (const parsed of parsedMentions) {
    if (!isMainGroupNodeOwnedLocally(parsed.nodeId, origin, assignedNodeIdOnHub, { mentionsNormalizedToLocal })) {
      continue;
    }
    if (parsed.kind === 'agent') {
      const matchedCoord = localCoords.find(
        (a) => a.id.trim().toLowerCase() === parsed.agentId.toLowerCase(),
      );
      if (matchedCoord) {
        const sid = matchedCoord.sessionId?.trim() || undefined;
        pushTarget({
          taskId: OWNER_TASK_ID,
          ...(sid ? { sessionId: sid } : {}),
          agentId: matchedCoord.id,
        });
      } else if (parsed.agentId === OWNER_TASK_ID) {
        pushTarget({ taskId: OWNER_TASK_ID, agentId: OWNER_TASK_ID });
      }
      continue;
    }
    if (parsed.kind === 'session' && parsed.taskId === OWNER_TASK_ID) {
      const matchedCoord = localCoords.find(
        (a) => a.sessionId?.trim().toLowerCase() === parsed.sessionId.toLowerCase(),
      );
      pushTarget({
        taskId: OWNER_TASK_ID,
        sessionId: parsed.sessionId,
        ...(matchedCoord ? { agentId: matchedCoord.id } : {}),
      });
      continue;
    }
    if (parsed.kind === 'task' && parsed.taskId === OWNER_TASK_ID) {
      const preferredCoord = localCoords.find((a) => a.id === OWNER_TASK_ID || a.id.endsWith('-high')) ?? localCoords[0];
      if (preferredCoord) {
        const sid = preferredCoord.sessionId?.trim() || undefined;
        pushTarget({
          taskId: OWNER_TASK_ID,
          ...(sid ? { sessionId: sid } : {}),
          agentId: preferredCoord.id,
        });
      } else {
        pushTarget({ taskId: OWNER_TASK_ID });
      }
    }
  }

  return targets;
}

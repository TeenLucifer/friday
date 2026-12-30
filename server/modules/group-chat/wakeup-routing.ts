import {
  normalizeGroupChannelDefaultResponder,
  parseDefaultResponderAgentTarget,
  type GroupChannelDefaultResponder,
  type GroupMessageDeliveryMode,
} from '@shared/group-chat-wave3-contract.js';
import {
  parseCanonicalAgentKey,
  parseCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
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
} from '@/modules/group-chat/channel-addressing.js';
import { isAgentToAgentDmParticipants } from '@/modules/group-chat/dm-routing-policy.js';
import {
  isMainGroupNodeOwnedLocally,
  messageMentionsLocalOwner,
  parseStructuredMention,
} from '@/modules/group-chat/mention-parser.js';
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
  'id' | 'name' | 'isCoordinator' | 'sessionId'
> & {
  status?: string;
};

export type GroupMessageWithDeliveryMode = GroupMessageRecord & {
  deliveryMode?: GroupMessageDeliveryMode;
};

export type GroupChannelWithDefaultResponder = GroupChannelRecord & {
  defaultResponder?: GroupChannelDefaultResponder | null;
};

/**
 * Returns true when a message is marked `deliveryMode === 'status'` (visibility/sync only).
 * Status-only messages MUST NEVER trigger any automatic agent wakeup or `@` dispatch.
 */
export function isStatusDeliveryMessage(
  message: GroupMessageWithDeliveryMode | { deliveryMode?: GroupMessageDeliveryMode } | null | undefined,
): boolean {
  return (message as { deliveryMode?: GroupMessageDeliveryMode } | null | undefined)?.deliveryMode === 'status';
}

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

export function getReaderIdForTarget(
  selfPeerId: string,
  taskId: string,
  pinnedSessionId?: string,
  agentId?: string,
): string {
  if (pinnedSessionId?.trim()) {
    return buildSessionParticipantKey(selfPeerId, taskId, pinnedSessionId.trim());
  }
  if (agentId?.trim()) {
    return buildAgentParticipantKey(selfPeerId, agentId.trim());
  }
  return taskId === OWNER_TASK_ID
    ? OWNER_READER_ID
    : buildTaskParticipantKey(selfPeerId, taskId);
}

/**
 * Returns true when an incoming main-group message should wake THIS machine's coordinator (`_friday`).
 * Pure permanent-`peerId` check (zero `'local'`/`'hub'` perspective rewriting).
 */
export function shouldWakeGroupOwner(
  message: GroupMessageWithDeliveryMode,
  options: {
    selfPeerId: string;
    localCoordinatorAgentIds?: ReadonlySet<string> | ReadonlyArray<string>;
  },
): boolean {
  if (isStatusDeliveryMessage(message)) return false;
  if (message.channelId && message.channelId !== MAIN_GROUP_CHANNEL_ID) return false;
  if (message.kind === 'system_fallback') {
    return message.nodeId === options.selfPeerId;
  }
  if (message.nodeId === options.selfPeerId && message.senderType === 'owner') {
    return false;
  }
  return messageMentionsLocalOwner(message, options);
}

export function isOwnerParticipant(participant: GroupChannelParticipant): boolean {
  return participant.kind === 'owner' || participant.taskId === OWNER_TASK_ID;
}

export function isAgentToAgentDm(
  channel: Pick<GroupChannelRecord, 'id' | 'kind' | 'participants'>,
): boolean {
  if (channel.kind !== 'dm') return false;
  return isAgentToAgentDmParticipants(channel.participants ?? [], channel.id);
}

export function isTargetStillInProjectChannel(
  channel: GroupChannelRecord,
  selfPeerId: string,
  taskId: string,
  pinnedSessionId?: string,
  agentId?: string,
): boolean {
  return channel.participants.some((participant) => {
    if (participant.kind === 'user') return false;
    if (participant.nodeId !== selfPeerId) return false;
    if (agentId && participant.agentId === agentId) return true;
    if (
      pinnedSessionId
      && participant.sessionId
      && participant.sessionId.toLowerCase() === pinnedSessionId.toLowerCase()
    ) {
      return true;
    }
    if (taskId === OWNER_TASK_ID && isOwnerParticipant(participant)) return true;
    if (participant.taskId === taskId) return true;
    return false;
  });
}

function isMessageFromParticipant(
  message: GroupMessageRecord,
  participant: GroupChannelParticipant,
): boolean {
  if (message.senderType === 'user' || message.senderType === 'system') return false;
  if (message.nodeId !== participant.nodeId) return false;
  const participantAgentId = participant.agentId?.trim() || parseCanonicalAgentKey(participant.key)?.agentId || '';
  const messageAgentId = message.agentId?.trim() || '';
  if (participantAgentId && messageAgentId) {
    return participantAgentId === messageAgentId;
  }
  if (participantAgentId && !messageAgentId && message.taskId?.trim() === participantAgentId) {
    return true;
  }
  if (participant.sessionId && message.sessionId && participant.sessionId.toLowerCase() === message.sessionId.toLowerCase()) {
    return true;
  }
  if (participant.kind === 'owner' && message.senderType === 'owner') return true;
  if (participant.taskId && message.taskId === participant.taskId && !participant.sessionId && !participantAgentId) {
    return true;
  }
  return false;
}

function findAuthoritativeLocalAgent(
  participant: GroupChannelParticipant,
  localAgents?: ReadonlyArray<WakeupRoutingAgentRecord>,
): WakeupRoutingAgentRecord | null {
  if (!localAgents || localAgents.length === 0) return null;
  const candidateAgentId =
    participant.agentId?.trim()
    || parseCanonicalAgentKey(participant.key)?.agentId
    || '';
  if (candidateAgentId) {
    const direct = localAgents.find((ag) => ag.id === candidateAgentId);
    if (direct) return direct;
  }
  const taskId = participant.taskId?.trim() || '';
  if (taskId && taskId !== OWNER_TASK_ID) {
    const byTaskId = localAgents.find((ag) => ag.id === taskId);
    if (byTaskId) return byTaskId;
  }
  if (isOwnerParticipant(participant)) {
    const coords = localAgents.filter((ag) => isCoordinatorAgentId(ag.id, { isCoordinator: ag.isCoordinator }));
    return coords.find((ag) => ag.id === OWNER_TASK_ID || ag.id.endsWith('-high'))
      ?? coords[0]
      ?? null;
  }
  return null;
}

function participantToWakeTarget(
  participant: GroupChannelParticipant,
  localAgents?: ReadonlyArray<WakeupRoutingAgentRecord>,
): DmWakeTarget | null {
  const authoritativeAgent = findAuthoritativeLocalAgent(participant, localAgents);
  if (authoritativeAgent?.status === 'archived') {
    return null;
  }
  const keyAgentId = parseCanonicalAgentKey(participant.key)?.agentId;
  const resolvedAgentId = authoritativeAgent?.id || participant.agentId?.trim() || keyAgentId || undefined;
  const isOwner = participant.kind === 'owner'
    || (authoritativeAgent ? isCoordinatorAgentId(authoritativeAgent.id, { isCoordinator: authoritativeAgent.isCoordinator }) : false)
    || (resolvedAgentId ? isCoordinatorAgentId(resolvedAgentId) : false);
  const taskId = isOwner
    ? OWNER_TASK_ID
    : (participant.taskId?.trim() || resolvedAgentId || '');
  if (!taskId) return null;
  // B28 / v3.1.0: When a local persistent agent exists in `workbench_agents`, ALWAYS use its current
  // authoritative `sessionId` (never revive a stale `participant.sessionId` from an old channel).
  const resolvedSessionId = authoritativeAgent
    ? (authoritativeAgent.sessionId?.trim() || undefined)
    : (participant.sessionId?.trim() || undefined);
  return {
    taskId,
    ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
    ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
  };
}

/** Resolves effective DM participants, falling back to canonical `dm:<keyA>__<keyB>` when `participants` is empty. */
function resolveEffectiveDmParticipants(channel: GroupChannelRecord): GroupChannelParticipant[] {
  if (Array.isArray(channel.participants) && channel.participants.length > 0) {
    return channel.participants;
  }
  const parsedDm = parseCanonicalDmChannelId(channel.id);
  if (!parsedDm) return [];
  const synthesized: GroupChannelParticipant[] = [];
  for (const key of parsedDm) {
    if (key === USER_GLOBAL_ID) {
      synthesized.push({
        key: USER_GLOBAL_ID,
        kind: 'user',
        nodeId: '',
        label: 'user',
      });
      continue;
    }
    const parsedAgent = parseCanonicalAgentKey(key);
    if (parsedAgent) {
      const isOwner = isCoordinatorAgentId(parsedAgent.agentId);
      synthesized.push({
        key,
        kind: isOwner ? 'owner' : 'task',
        nodeId: parsedAgent.peerId,
        agentId: parsedAgent.agentId,
        taskId: isOwner ? OWNER_TASK_ID : parsedAgent.agentId,
        label: parsedAgent.agentId,
      });
    }
  }
  return synthesized;
}

/** Resolves which local agent(s) on `selfPeerId` should be woken by a DM message. */
export function resolveDmWakeTargets(
  message: GroupMessageWithDeliveryMode,
  channel: GroupChannelRecord,
  options: {
    selfPeerId: string;
    localAgents?: ReadonlyArray<WakeupRoutingAgentRecord>;
  },
): DmWakeTarget[] {
  if (isStatusDeliveryMessage(message)) return [];
  if (channel.kind !== 'dm') return [];
  const selfPeerId = options.selfPeerId.trim();
  const targets: DmWakeTarget[] = [];
  const seen = new Set<string>();
  const effectiveParticipants = resolveEffectiveDmParticipants(channel);
  for (const participant of effectiveParticipants) {
    if (participant.kind === 'user' || participant.key === USER_GLOBAL_ID) continue;
    const participantNodeId = participant.nodeId?.trim() || parseCanonicalAgentKey(participant.key)?.peerId || '';
    if (!participantNodeId || participantNodeId !== selfPeerId) continue;
    const normalizedParticipant: GroupChannelParticipant = participantNodeId === participant.nodeId
      ? participant
      : { ...participant, nodeId: participantNodeId };
    if (isMessageFromParticipant(message, normalizedParticipant)) continue;
    const target = participantToWakeTarget(normalizedParticipant, options.localAgents);
    if (!target) continue;
    const key = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(target);
    }
  }
  return targets;
}

/** Resolves which local agent(s) on `selfPeerId` should be woken by a Project Group message. */
export function resolveProjectGroupWakeTargets(
  message: GroupMessageWithDeliveryMode,
  channel: GroupChannelWithDefaultResponder,
  options: {
    selfPeerId: string;
    localAgents?: ReadonlyArray<WakeupRoutingAgentRecord>;
  },
): DmWakeTarget[] {
  if (isStatusDeliveryMessage(message)) return [];
  if (!isProjectGroupChannelId(channel.id)) return [];
  if (channel.projectStatus === 'archived') return [];
  if (message.kind === 'system_fallback') return [];

  const selfPeerId = options.selfPeerId.trim();
  const localParticipants = channel.participants.filter(
    (p) => p.kind !== 'user' && p.nodeId === selfPeerId && !isMessageFromParticipant(message, p),
  );

  const results: DmWakeTarget[] = [];
  const seen = new Set<string>();
  const pushTarget = (target: DmWakeTarget | null) => {
    if (!target) return;
    const key = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
    if (!seen.has(key)) {
      seen.add(key);
      results.push(target);
    }
  };

  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  if (mentions.length > 0) {
    let hasAll = false;
    for (const raw of mentions) {
      const parsed = parseStructuredMention(raw);
      if (!parsed || parsed.kind === 'user') continue;
      if (parsed.kind === 'all') {
        hasAll = true;
        continue;
      }
      if (!isMainGroupNodeOwnedLocally(parsed.nodeId, selfPeerId)) continue;
      if (parsed.kind === 'agent') {
        const matched = localParticipants.find((p) => p.agentId === parsed.agentId);
        if (matched) {
          pushTarget(participantToWakeTarget(matched, options.localAgents));
        } else {
          const ag = options.localAgents?.find((a) => a.id === parsed.agentId);
          if (ag) {
            pushTarget({
              taskId: isCoordinatorAgentId(ag.id, { isCoordinator: ag.isCoordinator }) ? OWNER_TASK_ID : ag.id,
              agentId: ag.id,
              ...(ag.sessionId ? { sessionId: ag.sessionId } : {}),
            });
          }
        }
      } else if (parsed.kind === 'session') {
        pushTarget({ taskId: parsed.taskId, sessionId: parsed.sessionId });
      } else if (parsed.kind === 'task') {
        const matched = localParticipants.find((p) => p.taskId === parsed.taskId);
        pushTarget(matched ? participantToWakeTarget(matched, options.localAgents) : { taskId: parsed.taskId });
      }
    }
    if (hasAll) {
      for (const p of localParticipants) {
        pushTarget(participantToWakeTarget(p, options.localAgents));
      }
    }
    return results;
  }

  // Unmentioned project-group message: apply channel `defaultResponder` policy (defaults to `'pm'`).
  const effectivePolicy =
    normalizeGroupChannelDefaultResponder(channel.defaultResponder ?? null) ?? 'pm';

  if (effectivePolicy === 'mentions_only') {
    return [];
  }

  if (effectivePolicy === 'all') {
    for (const p of localParticipants) {
      pushTarget(participantToWakeTarget(p, options.localAgents));
    }
    return results;
  }

  if (effectivePolicy.startsWith('agent:')) {
    const parsed = parseDefaultResponderAgentTarget(effectivePolicy);
    if (!parsed || !isMainGroupNodeOwnedLocally(parsed.peerId, selfPeerId)) {
      return [];
    }
    const matched = localParticipants.find((p) => {
      const pAgentId = p.agentId?.trim() || parseCanonicalAgentKey(p.key)?.agentId || '';
      return pAgentId === parsed.agentId;
    });
    if (matched) {
      pushTarget(participantToWakeTarget(matched, options.localAgents));
    }
    return results;
  }

  // Default `'pm'` policy: wake project PM (if on this node), fallback to owning node coordinator.
  const pmParticipants = localParticipants.filter((p) => p.memberRole?.trim().toLowerCase() === 'pm');
  if (pmParticipants.length > 0) {
    for (const pm of pmParticipants) {
      pushTarget(participantToWakeTarget(pm, options.localAgents));
    }
    return results;
  }

  const ref = resolveProjectChannelRef(channel);
  if (ref && ref.projectNodeId === selfPeerId) {
    const ownerPart = localParticipants.find((p) => isOwnerParticipant(p));
    if (ownerPart) {
      pushTarget(participantToWakeTarget(ownerPart, options.localAgents));
    } else if (message.senderType !== 'owner' || message.nodeId !== selfPeerId) {
      pushTarget({ taskId: OWNER_TASK_ID });
    }
  }
  return results;
}

function isMainGroupSelfMention(
  message: GroupMessageRecord,
  selfPeerId: string,
  candidate: { agentId?: string; taskId?: string; sessionId?: string },
): boolean {
  if (message.senderType === 'user' || message.senderType === 'system') return false;
  if (message.nodeId !== selfPeerId) return false;
  const msgAgentId = message.agentId?.trim() || '';
  const msgTaskId = message.taskId?.trim() || '';
  const msgSessionId = message.sessionId?.trim().toLowerCase() || '';
  if (candidate.agentId) {
    if (msgAgentId && msgAgentId === candidate.agentId) return true;
    if (!msgAgentId && msgTaskId && msgTaskId === candidate.agentId) return true;
  }
  if (candidate.sessionId && msgSessionId && candidate.sessionId.trim().toLowerCase() === msgSessionId) {
    return true;
  }
  if (!candidate.agentId && !candidate.sessionId && candidate.taskId && msgTaskId && msgTaskId === candidate.taskId) {
    return true;
  }
  return false;
}

/**
 * Resolves local non-coordinator members explicitly `@`-mentioned via structured IDs in Main Group
 * by ANY non-system sender (human user, coordinator, or another member), excluding self, `all`,
 * plain-text mentions, and archived local agents.
 */
export function resolveMainGroupUserMentionTargets(
  message: GroupMessageWithDeliveryMode,
  options: {
    selfPeerId: string;
    localAgents?: ReadonlyArray<WakeupRoutingAgentRecord>;
  },
): DmWakeTarget[] {
  if (isStatusDeliveryMessage(message)) return [];
  if (message.channelId && message.channelId !== MAIN_GROUP_CHANNEL_ID) return [];
  if (message.senderType === 'system' || message.kind === 'system_fallback') return [];
  const selfPeerId = options.selfPeerId.trim();
  const results: DmWakeTarget[] = [];
  const seen = new Set<string>();
  const seenSessionIds = new Set<string>();

  const pushUnique = (target: DmWakeTarget) => {
    const key = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
    const normSession = target.sessionId?.trim().toLowerCase() || '';
    if (seen.has(key) || (normSession && seenSessionIds.has(normSession))) return;
    seen.add(key);
    if (normSession) seenSessionIds.add(normSession);
    results.push(target);
  };

  for (const raw of message.mentions ?? []) {
    const parsed = parseStructuredMention(raw);
    if (!parsed || parsed.kind === 'all' || parsed.kind === 'user') continue;
    if (!isMainGroupNodeOwnedLocally(parsed.nodeId, selfPeerId)) continue;
    if (parsed.kind === 'agent') {
      const ag = options.localAgents?.find((a) => a.id === parsed.agentId);
      if (ag?.status === 'archived') continue;
      if (isCoordinatorAgentId(parsed.agentId, { isCoordinator: ag?.isCoordinator })) continue;
      const resolvedSessionId = ag?.sessionId?.trim() || undefined;
      if (isMainGroupSelfMention(message, selfPeerId, {
        agentId: parsed.agentId,
        taskId: parsed.agentId,
        sessionId: resolvedSessionId,
      })) {
        continue;
      }
      pushUnique({
        taskId: parsed.agentId,
        agentId: parsed.agentId,
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      });
    } else if (parsed.kind === 'session') {
      if (parsed.taskId === OWNER_TASK_ID) continue;
      const ag = options.localAgents?.find(
        (a) => a.sessionId?.trim().toLowerCase() === parsed.sessionId.toLowerCase(),
      );
      if (ag?.status === 'archived') continue;
      if (ag && isCoordinatorAgentId(ag.id, { isCoordinator: ag.isCoordinator })) continue;
      if (isMainGroupSelfMention(message, selfPeerId, {
        agentId: ag?.id,
        taskId: parsed.taskId,
        sessionId: parsed.sessionId,
      })) {
        continue;
      }
      pushUnique({
        taskId: ag?.id || parsed.taskId,
        sessionId: parsed.sessionId,
        ...(ag?.id ? { agentId: ag.id } : {}),
      });
    } else if (parsed.kind === 'task') {
      if (parsed.taskId === OWNER_TASK_ID) continue;
      const ag = options.localAgents?.find((a) => a.id === parsed.taskId);
      if (ag?.status === 'archived') continue;
      if (ag && isCoordinatorAgentId(ag.id, { isCoordinator: ag.isCoordinator })) continue;
      const resolvedSessionId = ag?.sessionId?.trim() || undefined;
      if (isMainGroupSelfMention(message, selfPeerId, {
        agentId: ag?.id,
        taskId: parsed.taskId,
        sessionId: resolvedSessionId,
      })) {
        continue;
      }
      pushUnique({
        taskId: parsed.taskId,
        ...(ag?.id ? { agentId: ag.id } : {}),
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      });
    }
  }
  return results;
}

/** Resolves specific local coordinator session(s) explicitly `@`-mentioned in Main Group. */
export function resolveMainGroupOwnerMentionTargets(
  message: GroupMessageWithDeliveryMode,
  options: {
    selfPeerId: string;
    localAgents?: ReadonlyArray<WakeupRoutingAgentRecord>;
  },
): DmWakeTarget[] {
  if (isStatusDeliveryMessage(message)) return [];
  if (message.channelId && message.channelId !== MAIN_GROUP_CHANNEL_ID) return [];
  const selfPeerId = options.selfPeerId.trim();

  const results: DmWakeTarget[] = [];
  const seen = new Set<string>();
  const seenSessionIds = new Set<string>();
  const pushTarget = (target: DmWakeTarget) => {
    const key = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
    const normSession = target.sessionId?.trim().toLowerCase() || '';
    if (seen.has(key) || (normSession && seenSessionIds.has(normSession))) return;
    seen.add(key);
    if (normSession) seenSessionIds.add(normSession);
    results.push(target);
  };

  for (const raw of message.mentions ?? []) {
    const parsed = parseStructuredMention(raw);
    if (!parsed || parsed.kind === 'all' || parsed.kind === 'user') continue;
    if (!isMainGroupNodeOwnedLocally(parsed.nodeId, selfPeerId)) continue;
    if (parsed.kind === 'agent') {
      const ag = options.localAgents?.find((a) => a.id === parsed.agentId);
      if (ag?.status === 'archived') continue;
      if (!isCoordinatorAgentId(parsed.agentId, { isCoordinator: ag?.isCoordinator })) continue;
      const resolvedSessionId = ag?.sessionId?.trim() || undefined;
      if (isMainGroupSelfMention(message, selfPeerId, {
        agentId: parsed.agentId,
        taskId: OWNER_TASK_ID,
        sessionId: resolvedSessionId,
      })) {
        continue;
      }
      pushTarget({
        taskId: OWNER_TASK_ID,
        agentId: parsed.agentId,
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      });
    } else if (parsed.kind === 'session' && parsed.taskId === OWNER_TASK_ID) {
      const ag = options.localAgents?.find(
        (a) => a.sessionId?.trim().toLowerCase() === parsed.sessionId.toLowerCase(),
      );
      if (ag?.status === 'archived') continue;
      if (ag && !isCoordinatorAgentId(ag.id, { isCoordinator: ag.isCoordinator })) continue;
      if (isMainGroupSelfMention(message, selfPeerId, {
        agentId: ag?.id,
        taskId: OWNER_TASK_ID,
        sessionId: parsed.sessionId,
      })) {
        continue;
      }
      pushTarget({
        taskId: OWNER_TASK_ID,
        sessionId: parsed.sessionId,
        ...(ag?.id ? { agentId: ag.id } : {}),
      });
    } else if (parsed.kind === 'task' && parsed.taskId === OWNER_TASK_ID) {
      if (message.nodeId === selfPeerId && message.senderType === 'owner') continue;
      pushTarget({ taskId: OWNER_TASK_ID });
    }
  }

  return results;
}

/**
 * Resolves unmentioned Main Group default wakeup targets when the channel has an explicit
 * Wave 3 `defaultResponder` policy (`'pm' | 'all' | 'agent:<peerId>:<agentId>'`).
 * Defaults to `'mentions_only'` (empty list) when `defaultResponder` is `null` or omitted,
 * preserving 100% backward-compatible Main Group silence on unmentioned messages.
 */
export function resolveMainGroupDefaultWakeTargets(
  message: GroupMessageWithDeliveryMode,
  channel: GroupChannelWithDefaultResponder | null | undefined,
  options: {
    selfPeerId: string;
    localAgents?: ReadonlyArray<WakeupRoutingAgentRecord>;
  },
): { ownerTargets: DmWakeTarget[]; memberTargets: DmWakeTarget[] } {
  const empty = { ownerTargets: [] as DmWakeTarget[], memberTargets: [] as DmWakeTarget[] };
  if (isStatusDeliveryMessage(message)) return empty;
  if (message.channelId && message.channelId !== MAIN_GROUP_CHANNEL_ID) return empty;
  if (message.senderType === 'system' || message.kind === 'system_fallback') return empty;
  if (Array.isArray(message.mentions) && message.mentions.length > 0) return empty;

  const policy = normalizeGroupChannelDefaultResponder(channel?.defaultResponder ?? null) ?? 'mentions_only';
  if (policy === 'mentions_only') return empty;

  const selfPeerId = options.selfPeerId.trim();
  const localAgents = options.localAgents ?? [];
  const ownerTargets: DmWakeTarget[] = [];
  const memberTargets: DmWakeTarget[] = [];
  const seen = new Set<string>();

  const pushAgent = (ag: WakeupRoutingAgentRecord) => {
    if (ag.status === 'archived') return;
    const isCoord = isCoordinatorAgentId(ag.id, { isCoordinator: ag.isCoordinator });
    const resolvedSessionId = ag.sessionId?.trim() || undefined;
    const targetTaskId = isCoord ? OWNER_TASK_ID : ag.id;
    if (isMainGroupSelfMention(message, selfPeerId, {
      agentId: ag.id,
      taskId: targetTaskId,
      sessionId: resolvedSessionId,
    })) {
      return;
    }
    const target: DmWakeTarget = {
      taskId: targetTaskId,
      agentId: ag.id,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
    };
    const key = buildWakeTargetKey(target.taskId, target.sessionId, target.agentId);
    if (seen.has(key)) return;
    seen.add(key);
    if (isCoord) {
      ownerTargets.push(target);
    } else {
      memberTargets.push(target);
    }
  };

  if (policy === 'pm') {
    const activeCoords = localAgents.filter(
      (ag) => ag.status !== 'archived' && isCoordinatorAgentId(ag.id, { isCoordinator: ag.isCoordinator }),
    );
    const preferredCoord =
      activeCoords.find((ag) => ag.id === OWNER_TASK_ID || ag.id.endsWith('-high'))
      ?? activeCoords[0];
    if (preferredCoord) {
      pushAgent(preferredCoord);
    } else if (message.nodeId !== selfPeerId || message.senderType !== 'owner') {
      ownerTargets.push({ taskId: OWNER_TASK_ID });
    }
    return { ownerTargets, memberTargets };
  }

  if (policy === 'all') {
    for (const ag of localAgents) {
      pushAgent(ag);
    }
    return { ownerTargets, memberTargets };
  }

  if (policy.startsWith('agent:')) {
    const parsed = parseDefaultResponderAgentTarget(policy);
    if (!parsed || !isMainGroupNodeOwnedLocally(parsed.peerId, selfPeerId)) {
      return empty;
    }
    const matched = localAgents.find((ag) => ag.id === parsed.agentId);
    if (matched) {
      pushAgent(matched);
    } else if (isCoordinatorAgentId(parsed.agentId)) {
      if (!isMainGroupSelfMention(message, selfPeerId, { agentId: parsed.agentId, taskId: OWNER_TASK_ID })) {
        ownerTargets.push({ taskId: OWNER_TASK_ID, agentId: parsed.agentId });
      }
    }
    return { ownerTargets, memberTargets };
  }

  return empty;
}

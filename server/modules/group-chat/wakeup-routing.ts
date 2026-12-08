import type { WorkbenchAgentsRepository } from '@/modules/database/index.js';
import {
  buildAgentParticipantKey,
  buildSessionParticipantKey,
  buildTaskParticipantKey,
  formatOwnerSessionDisplayName,
  isCoordinatorAgentId,
  isProjectGroupChannelId,
  isSameParticipantNode,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_PARTICIPANT_KEY,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  parseGroupMemberIdTarget,
  parseParticipantKey,
  USER_PARTICIPANT_KEY,
} from '@/modules/group-chat/channel-addressing.js';
import type { GroupChatService } from '@/modules/group-chat/group-chat.service.js';
import {
  contentMentionsFullName,
  extractInlineMentions,
  matchLongestFullNameMentions,
  messageMentionsOwner,
  normalizeMentionToken,
  stripMarkdownCodeForMentions,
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

export function isOwnerParticipant(participant: GroupChannelParticipant): boolean {
  return (
    participant.kind === 'owner'
    || (participant.taskId === OWNER_TASK_ID && (participant.nodeId === LOCAL_NODE_ID || participant.nodeId === 'hub'))
  );
}

export function isAgentToAgentDm(channel: GroupChannelRecord): boolean {
  if (channel.kind !== 'dm') return false;
  if (channel.participants.length < 2) return false;
  if (channel.participants.some((participant) => isOwnerParticipant(participant))) return false;
  return channel.participants.every((participant) => participant.kind === 'task' || participant.kind === 'session');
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
  listLocalAgents?: () => WakeupRoutingAgentRecord[];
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
    agent: WakeupRoutingAgentRecord,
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

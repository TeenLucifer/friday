import { parseCanonicalAgentKey, parseCanonicalDmChannelId } from '@shared/sync-contract';
import {
  lookupAuthoritativeAgentMeta,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import { doesStructuredMentionMatchMember } from '@/modules/group-chat/structuredMentions';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelParticipant,
  GroupChannelSummary,
  GroupMemberRecord,
  GroupMessage,
} from '@/shared/types';

export type ParticipantLiveStatus = 'busy' | 'idle' | 'offline';

export type ResolveParticipantStatusOptions = {
  /** Current DM channel ID when scoping busy attribution to a single active DM channel. */
  channelId?: string;
  /** Map from `getMemberBusyKey(member)` to the single DM `channelId` where that member is currently busy. */
  busyChannelByMember?: ReadonlyMap<string, string>;
};

const RECENT_DM_ACTIVITY_WINDOW_MS = 30 * 60 * 1_000;

function normalizeParticipantNodeId(nodeId?: string | null): string {
  return normalizePeerId(nodeId);
}

/** Canonical member key (`nodeId:taskId:sessionId` or `nodeId:taskId`) used for per-channel busy attribution. */
export function getMemberBusyKey(
  member: Pick<GroupMemberRecord, 'nodeId' | 'taskId' | 'sessionId'>,
): string {
  const nodeId = normalizeParticipantNodeId(member.nodeId);
  const taskId = member.taskId?.trim() || '';
  const sessionId = member.sessionId?.trim() || '';
  return sessionId ? `${nodeId}:${taskId}:${sessionId}` : `${nodeId}:${taskId}`;
}

function doesMemberMatchParticipant(
  member: GroupMemberRecord,
  participant: GroupChannelParticipant,
): boolean {
  if (participant.kind === 'user') return false;
  if (normalizeParticipantNodeId(participant.nodeId) !== normalizeParticipantNodeId(member.nodeId)) {
    return false;
  }
  const pWithMeta = participant as ParticipantWithAgentMeta;
  const pAgentId = pWithMeta.agentId?.trim() || extractAgentIdFromKey(participant.key) || '';
  const mAgentId = member.agentId?.trim() || '';
  if (pAgentId && mAgentId) {
    return pAgentId === mAgentId;
  }
  const pKey = participant.key?.trim() || '';
  if (pKey && member.mentionId?.trim() === pKey) {
    return true;
  }
  const pTaskId = participant.taskId?.trim() || '';
  const mTaskId = member.taskId?.trim() || '';
  if (!pTaskId || pTaskId !== mTaskId) return false;
  const pSessionId = participant.sessionId?.trim() || '';
  if (pSessionId) {
    return (member.sessionId?.trim() || '') === pSessionId;
  }
  return true;
}

function isLastMessageFromMember(
  channel: GroupChannelSummary,
  member: GroupMemberRecord,
  messagesByChannel?: Record<string, GroupMessage[]>,
): boolean {
  const mNodeId = normalizeParticipantNodeId(member.nodeId);
  const mTaskId = member.taskId?.trim() || '';
  const mSessionId = member.sessionId?.trim() || '';

  const loadedMessages = messagesByChannel?.[channel.id];
  if (loadedMessages && loadedMessages.length > 0) {
    const lastMsg = loadedMessages[loadedMessages.length - 1];
    if (lastMsg.senderType === 'user' || lastMsg.senderType === 'system') {
      return false;
    }
    if (
      normalizeParticipantNodeId(lastMsg.nodeId) === mNodeId
      && (lastMsg.taskId?.trim() || '') === mTaskId
    ) {
      const msgSessionId = lastMsg.sessionId?.trim() || '';
      if (msgSessionId && mSessionId) {
        return msgSessionId === mSessionId;
      }
      return true;
    }
    return false;
  }

  const lastSender = channel.lastSenderName?.trim() || '';
  if (!lastSender) return false;
  if (
    lastSender === '我'
    || lastSender === '老板'
    || lastSender === '用户'
    || channel.participants.some((p) => p.kind === 'user' && p.label?.trim() === lastSender)
  ) {
    return false;
  }

  const isOwner = member.role === 'owner' || mTaskId === '_friday';
  if (isOwner) {
    if (lastSender === '星期五') return true;
    if (lastSender.startsWith('星期五 · ') || lastSender.startsWith('星期五-')) {
      const memberSessionLabel = member.sessionLabel?.trim();
      if (!memberSessionLabel) return true;
      const normalizedOwner = formatOwnerDisplayName(memberSessionLabel);
      return (
        formatOwnerDisplayName(lastSender) === normalizedOwner
        || lastSender === normalizedOwner
        || lastSender === normalizedOwner.replace(/^星期五 · /, '星期五-')
      );
    }
    return false;
  }

  const matchingParticipant = channel.participants.find((p) => doesMemberMatchParticipant(member, p));
  const candidateNames = new Set<string>();
  const pushName = (value?: string | null) => {
    const trimmed = value?.trim();
    if (trimmed) candidateNames.add(trimmed);
  };
  pushName(member.taskTitle);
  pushName(member.taskId);
  pushName(member.sessionLabel);
  if (member.taskTitle?.trim() && member.sessionLabel?.trim()) {
    pushName(`${member.taskTitle.trim()} · ${member.sessionLabel.trim()}`);
    pushName(`${member.taskTitle.trim()}-${member.sessionLabel.trim()}`);
  }
  if (matchingParticipant) {
    pushName(matchingParticipant.label);
    pushName(matchingParticipant.taskTitle);
    pushName(matchingParticipant.sessionLabel);
  }
  return candidateNames.has(lastSender);
}

function getChannelActivityTimestampMs(
  channel: GroupChannelSummary,
  messagesByChannel?: Record<string, GroupMessage[]>,
): number {
  let latest = Date.parse(channel.lastMessageAt || '');
  const loaded = messagesByChannel?.[channel.id];
  if (loaded && loaded.length > 0) {
    const msgTs = Date.parse(loaded[loaded.length - 1].createdAt || '');
    if (Number.isFinite(msgTs) && (!Number.isFinite(latest) || msgTs > latest)) {
      latest = msgTs;
    }
  }
  return latest;
}

function isMessageFromMember(msg: GroupMessage, member: GroupMemberRecord): boolean {
  if (msg.senderType === 'user' || msg.senderType === 'system') return false;
  const mNodeId = normalizeParticipantNodeId(member.nodeId);
  const mTaskId = member.taskId?.trim() || '';
  if (!mTaskId) return false;
  if (normalizeParticipantNodeId(msg.nodeId) !== mNodeId) return false;
  if ((msg.taskId?.trim() || '') !== mTaskId) return false;
  const mSessionId = member.sessionId?.trim() || '';
  const msgSessionId = msg.sessionId?.trim() || '';
  if (mSessionId && msgSessionId) {
    return msgSessionId === mSessionId;
  }
  return true;
}

function doesMainGroupInvolveMemberRecently(
  channel: GroupChannelSummary,
  member: GroupMemberRecord,
  messagesByChannel: Record<string, GroupMessage[]> | undefined,
  nowMs: number,
): boolean {
  const isOwner = member.role === 'owner' || member.taskId === '_friday';
  if (isOwner && isLocalNode(normalizeParticipantNodeId(member.nodeId))) return true;
  if (isLastMessageFromMember(channel, member, messagesByChannel)) return true;

  const loadedMessages = messagesByChannel?.[channel.id];
  if (loadedMessages && loadedMessages.length > 0) {
    for (let i = loadedMessages.length - 1; i >= 0; i -= 1) {
      const msg = loadedMessages[i];
      const msgTs = Date.parse(msg.createdAt || '');
      if (Number.isFinite(msgTs) && nowMs - msgTs > RECENT_DM_ACTIVITY_WINDOW_MS) {
        break;
      }
      if (isMessageFromMember(msg, member)) return true;
      if (
        Array.isArray(msg.mentions)
        && msg.mentions.some((mention) => doesStructuredMentionMatchMember(mention, member))
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Attributes each globally busy (`alive && busy`) member to at most ONE channel across `group`,
 * `project`, and `dm` so that working in a group/project chat, an active 2-agent DM, or directly
 * in the CLI never lights up false spinners on stale 1v1 DMs or gets stolen by a newer `@` in
 * another channel:
 * 0. Authoritative backend execution channel: if `member.activeChannelId` is non-empty and matches
 *    a non-archived, non-deleted channel in `channels`, attribute directly to `member.activeChannelId`.
 * 1. Fallback priority: among recently active (<30m) channels involving this member whose latest
 *    sender is NOT this member (awaiting reply), pick the most recent activity timestamp.
 * 2. Fallback secondary: if the member just sent an interim update within the last 30m and kept
 *    working, pick their most recently active (<30m) channel (`group`, `project`, or `dm`).
 * 3. No stale fallback: if no channel had activity involving this member in the last 30m, return
 *    no channel attribution so old 1v1 DMs stay calmly `idle`.
 */
export function resolveBusyChannelByMember(
  channels: readonly GroupChannelSummary[],
  members: readonly GroupMemberRecord[],
  messagesByChannel?: Record<string, GroupMessage[]>,
  nowMs: number = Date.now(),
): Map<string, string> {
  const result = new Map<string, string>();
  if (channels.length === 0 || members.length === 0) return result;

  const activeChannelById = new Map<string, GroupChannelSummary>();
  for (const channel of channels) {
    if (channel.deletedAt || isArchivedProjectChannel(channel)) continue;
    activeChannelById.set(channel.id, channel);
  }

  for (const member of members) {
    if (!member.alive || !member.busy) continue;
    const memberKey = getMemberBusyKey(member);
    if (result.has(memberKey)) continue;

    const explicitActiveChannelId = member.activeChannelId?.trim() || '';
    if (explicitActiveChannelId && activeChannelById.has(explicitActiveChannelId)) {
      result.set(memberKey, explicitActiveChannelId);
      continue;
    }

    let bestAwaitingChannel: GroupChannelSummary | null = null;
    let bestAwaitingTs = Number.NEGATIVE_INFINITY;
    let bestRecentChannel: GroupChannelSummary | null = null;
    let bestRecentTs = Number.NEGATIVE_INFINITY;

    for (const channel of channels) {
      const ts = getChannelActivityTimestampMs(channel, messagesByChannel);
      if (!Number.isFinite(ts) || nowMs - ts > RECENT_DM_ACTIVITY_WINDOW_MS) continue;

      const isProject = isProjectGroupChannel(channel);
      const isInvolved =
        channel.kind === 'dm' || isProject
          ? channel.participants.some((participant) => doesMemberMatchParticipant(member, participant))
          : doesMainGroupInvolveMemberRecently(channel, member, messagesByChannel, nowMs);

      if (!isInvolved) continue;

      if (ts > bestRecentTs) {
        bestRecentTs = ts;
        bestRecentChannel = channel;
      }

      if (!isLastMessageFromMember(channel, member, messagesByChannel) && ts > bestAwaitingTs) {
        bestAwaitingTs = ts;
        bestAwaitingChannel = channel;
      }
    }

    const chosen = bestAwaitingChannel ?? bestRecentChannel;
    if (chosen) {
      result.set(memberKey, chosen.id);
    }
  }

  return result;
}

/**
 * Matches a channel participant against live `members` from `/api/group/members` as a single source of truth:
 * - Exact match on `(normalizePeerId(nodeId), taskId, sessionId)` when `participant.sessionId` is present.
 * - Task-level aggregation on `(normalizePeerId(nodeId), taskId)` when `participant.sessionId` is absent.
 * - Any matched member with `alive && busy` always reports `'busy'`, else any `alive` reports `'idle'`, else `'offline'`.
 * - `_options` is kept optional for backward compatibility and never suppresses a genuinely busy member.
 * - Returns `null` for `user` participants or when `members` is omitted.
 */
export function resolveParticipantStatus(
  participant: GroupChannelParticipant | null | undefined,
  members?: readonly GroupMemberRecord[],
  _options?: ResolveParticipantStatusOptions,
): ParticipantLiveStatus | null {
  if (!participant || participant.kind === 'user' || !members) return null;

  const targetNodeId = normalizeParticipantNodeId(participant.nodeId);
  const pWithMeta = participant as ParticipantWithAgentMeta;
  const targetAgentId = pWithMeta.agentId?.trim() || extractAgentIdFromKey(participant.key) || '';
  const targetMentionKey = participant.key?.trim() || '';
  const targetTaskId = participant.taskId?.trim() || '';
  const targetSessionId = participant.sessionId?.trim() || '';

  if (!targetAgentId && !targetTaskId && !targetMentionKey) return null;

  // B28: Pass 1 — Match by authoritative `(nodeId, agentId)` or `mentionId` first so a stale
  // `participant.sessionId` left on an older DM/channel never grays out a live agent.
  if (targetAgentId || targetMentionKey.startsWith('agent:')) {
    let matchedAnyByAgent = false;
    let hasAliveByAgent = false;
    for (const member of members) {
      if (normalizeParticipantNodeId(member.nodeId) !== targetNodeId) continue;
      const agentMatched = Boolean(targetAgentId && member.agentId?.trim() === targetAgentId);
      const mentionMatched = Boolean(targetMentionKey && member.mentionId?.trim() === targetMentionKey);
      if (!agentMatched && !mentionMatched) continue;
      matchedAnyByAgent = true;
      const isAlive = Boolean(member.alive);
      if (isAlive && Boolean(member.busy)) {
        return 'busy';
      }
      if (isAlive) {
        hasAliveByAgent = true;
      }
    }
    if (matchedAnyByAgent) {
      return hasAliveByAgent ? 'idle' : 'offline';
    }
  }

  // Pass 2 — Fallback for non-agent / legacy task-or-session scoped participants.
  if (!targetTaskId) return 'offline';

  let matchedAnyByTaskSession = false;
  let hasAlive = false;
  for (const member of members) {
    if (member.taskId?.trim() !== targetTaskId) continue;
    const memberNodeId = normalizeParticipantNodeId(member.nodeId);
    if (memberNodeId !== targetNodeId) continue;
    if (targetSessionId && (member.sessionId?.trim() || '') !== targetSessionId) continue;

    matchedAnyByTaskSession = true;
    const isAlive = Boolean(member.alive);
    if (isAlive && Boolean(member.busy)) {
      return 'busy';
    }
    if (isAlive) {
      hasAlive = true;
    }
  }

  // If an owner/coordinator participant had a stale sessionId and matched nothing, check live owners on that node.
  if (!matchedAnyByTaskSession && targetSessionId && isOwnerParticipant(participant)) {
    for (const member of members) {
      if (normalizeParticipantNodeId(member.nodeId) !== targetNodeId) continue;
      if (member.role !== 'owner' && member.taskId?.trim() !== '_friday') continue;
      const isAlive = Boolean(member.alive);
      if (isAlive && Boolean(member.busy)) {
        return 'busy';
      }
      if (isAlive) {
        hasAlive = true;
      }
    }
  }

  return hasAlive ? 'idle' : 'offline';
}

const OWNER_PREFIX_CHECK_REGEX = /^星期五\s*[·-]/;
const OWNER_PREFIX_STRIP_REGEX = /^(?:星期五\s*[·-]\s*)+/;

/**
 * Formats the coordinator ("星期五") display name without ever stacking duplicate
 * `星期五 · 星期五 · ...` prefixes (e.g. when `sessionLabel` is already `星期五 · high`).
 */
export function formatOwnerDisplayName(rawLabel?: string | null): string {
  const clean = rawLabel?.trim() ?? '';
  if (!clean || clean === '星期五') return '星期五';
  if (OWNER_PREFIX_CHECK_REGEX.test(clean)) {
    const suffix = clean.replace(OWNER_PREFIX_STRIP_REGEX, '').trim();
    if (!suffix || suffix === '星期五') return '星期五';
    return `星期五 · ${suffix}`;
  }
  return `星期五 · ${clean}`;
}

export type ChannelDisplayInfo = {
  /** Clean display title with redundant `我 ↔ ` / `星期五 ↔ ` prefixes stripped. */
  title: string;
  /** Subtle badge shown next to transparent agent DMs (e.g. `围观`). */
  badge: string | null;
  /** Visual avatar mode: Master Ball for main group, single Pokémon ONLY for User ↔ Agent, dual Pokémon for all 2-Agent DMs (including Friday ↔ Agent). */
  avatarMode: 'group' | 'single' | 'dual' | 'user';
  primaryAgent: GroupChannelParticipant | null;
  secondaryAgent: GroupChannelParticipant | null;
  /** Sole target task/session for DM header quick context tools (set for User ↔ Agent and Friday ↔ Agent; null for 2 non-Friday agents). */
  focusAgent: GroupChannelParticipant | null;
};

type ParticipantWithAgentMeta = GroupChannelParticipant & {
  agentId?: string | null;
};

function isOwnerParticipant(participant: GroupChannelParticipant): boolean {
  return participant.kind === 'owner' || participant.taskId === '_friday';
}

function extractAgentIdFromKey(key?: string | null): string | null {
  const trimmed = key?.trim() || '';
  if (!trimmed.startsWith('agent:')) return null;
  const parts = trimmed.split(':');
  return parts.length === 3 && parts[2]?.trim() ? parts[2].trim() : null;
}

function resolveParticipantDisplayName(
  participant: GroupChannelParticipant,
  agentAvatarIndex?: AgentAvatarIndex | null,
): string {
  const isOwner = isOwnerParticipant(participant);
  const pWithMeta = participant as ParticipantWithAgentMeta;
  const resolvedAgentId = pWithMeta.agentId?.trim() || extractAgentIdFromKey(participant.key);
  const authMeta = lookupAuthoritativeAgentMeta(
    {
      nodeId: participant.nodeId,
      agentId: resolvedAgentId,
      taskId: isOwner ? '_friday' : participant.taskId,
      sessionId: participant.sessionId,
    },
    agentAvatarIndex,
  );
  const authoritativeName = authMeta?.name?.trim();
  if (authoritativeName) {
    return authoritativeName;
  }

  if (isOwner) {
    const cleanLabel = participant.label?.trim();
    if (cleanLabel && cleanLabel !== '_friday' && cleanLabel !== '星期五') {
      return cleanLabel;
    }
    return formatOwnerDisplayName(participant.sessionLabel);
  }

  return (
    participant.label?.trim()
    || participant.sessionLabel?.trim()
    || participant.taskTitle?.trim()
    || participant.taskId
    || '成员'
  );
}

function formatParticipantDisplayName(
  participant: GroupChannelParticipant,
  agentAvatarIndex?: AgentAvatarIndex | null,
): string {
  return resolveParticipantDisplayName(participant, agentAvatarIndex);
}

function formatShortDualParticipantName(
  participant: GroupChannelParticipant,
  agentAvatarIndex?: AgentAvatarIndex | null,
): string {
  return resolveParticipantDisplayName(participant, agentAvatarIndex);
}

/** Returns true when a channel is a dedicated FRIDAY 2.0 project group chat (`kind === "project"` or `id = "project:<uuid>"` / legacy `"project:<nodeId>:<taskId>"`). */
export function isProjectGroupChannel(
  channel: Pick<GroupChannelSummary, 'id'> & { kind?: string },
): boolean {
  return (
    channel.kind === 'project'
    || (typeof channel.id === 'string' && channel.id.startsWith('project:'))
  );
}

/** Returns true when a project group channel belongs to an archived/closed project (`projectStatus === 'archived'`). */
export function isArchivedProjectChannel(
  channel: Pick<GroupChannelSummary, 'id' | 'projectStatus'> & { kind?: string },
): boolean {
  return isProjectGroupChannel(channel) && channel.projectStatus === 'archived';
}

/**
 * Returns true when a channel is an agent-to-agent collaboration DM (`dm:agent:A__agent:B`)
 * that does not include the human boss (`user:global`).
 * Rendered in the read-only "员工协作（旁观）" section without polluting boss unread counts or agent cursors.
 */
export function isAgentToAgentDmChannel(
  channel: Pick<GroupChannelSummary, 'id' | 'participants'> & { kind?: string } | null | undefined,
): boolean {
  if (!channel) return false;
  if (channel.kind !== 'dm' || isProjectGroupChannel(channel)) return false;
  const participants = Array.isArray(channel.participants) ? channel.participants : [];
  const hasUserParticipant = participants.some(
    (participant) => participant.kind === 'user' || participant.key === 'user:global',
  );
  if (hasUserParticipant) return false;

  const agentParticipantCount = participants.filter((participant) => participant.kind !== 'user').length;
  if (agentParticipantCount >= 2) return true;

  const parsedDm = parseCanonicalDmChannelId(channel.id);
  if (parsedDm) {
    return (
      !parsedDm.includes('user:global')
      && parsedDm.every((key) => Boolean(parseCanonicalAgentKey(key)))
    );
  }
  return false;
}

export type ProjectChannelTarget = {
  nodeId: string;
  taskId: string;
};

/**
 * Resolves the `(nodeId, taskId)` project reference owned by a project group channel:
 * 1. Prefer explicit `channel.projectId` + `channel.projectNodeId` metadata (`project:<uuid>`).
 * 2. Fallback to legacy 3-segment `project:<nodeId>:<taskId>` channel IDs when metadata is absent.
 */
export function resolveProjectChannelTarget(
  channel: Pick<GroupChannelSummary, 'id' | 'projectNodeId' | 'projectId'> & { kind?: string },
): ProjectChannelTarget | null {
  if (!isProjectGroupChannel(channel)) return null;
  const metaProjectId = channel.projectId?.trim() || '';
  if (metaProjectId) {
    return {
      nodeId: normalizePeerId(channel.projectNodeId),
      taskId: metaProjectId,
    };
  }
  if (typeof channel.id === 'string' && channel.id.startsWith('project:')) {
    const rest = channel.id.slice('project:'.length);
    const splitIdx = rest.indexOf(':');
    if (splitIdx > 0 && splitIdx < rest.length - 1) {
      const nodeId = normalizePeerId(rest.slice(0, splitIdx));
      const taskId = rest.slice(splitIdx + 1).trim();
      if (taskId) {
        return { nodeId, taskId };
      }
    }
  }
  return null;
}

/**
 * Returns the stable badge seed for a group or project-group channel:
 * prefers `channel.projectId` so migrating a project group from legacy `project:<nodeId>:<taskId>`
 * to global immutable `project:<uuid>` keeps its exact deterministic Kanto Gym Badge.
 */
export function resolveProjectChannelBadgeSeed(
  channel: Pick<GroupChannelSummary, 'id' | 'projectId'>,
): string {
  return channel.projectId?.trim() || channel.id;
}

/**
 * Normalizes channel titles and avatar presentation for Feishu/Linear-grade DM lists:
 * - Project group (`project:<nodeId>:<taskId>`): displays `<项目名> · 项目群` with group emblem.
 * - Main group (`group`): keeps `工作群` with Master Ball emblem.
 * - User ↔ Agent/Friday: strips `我 ↔ `, shows clean peer name + single large avatar.
 * - Friday ↔ Agent: strips `星期五 ↔ `, shows the Agent's name + staggered dual avatars (Arceus + Agent) + subtle `围观` badge.
 * - Agent A ↔ Agent B (two non-Friday agents): shows concise `A ↔ B` + staggered dual avatars + `围观` badge.
 */
export function resolveChannelDisplay(
  channel: GroupChannelSummary,
  agentAvatarIndex?: AgentAvatarIndex | null,
): ChannelDisplayInfo {
  if (isProjectGroupChannel(channel)) {
    const rawTitle = (channel.title || '').trim();
    const baseTitle = rawTitle.replace(/\s*[·\-]\s*项目群$/, '').trim() || rawTitle || '项目';
    return {
      title: `${baseTitle} · 项目群`,
      badge: null,
      avatarMode: 'group',
      primaryAgent: null,
      secondaryAgent: null,
      focusAgent: null,
    };
  }

  if (channel.kind === 'group') {
    return {
      title: channel.title,
      badge: null,
      avatarMode: 'group',
      primaryAgent: null,
      secondaryAgent: null,
      focusAgent: null,
    };
  }

  const agentParticipants = channel.participants.filter((participant) => participant.kind !== 'user');

  // 1. User ↔ sole Agent (or sole Friday session): clean peer name + single avatar.
  if (agentParticipants.length === 1) {
    const soleAgent = agentParticipants[0];
    return {
      title: formatParticipantDisplayName(soleAgent, agentAvatarIndex),
      badge: null,
      avatarMode: 'single',
      primaryAgent: soleAgent,
      secondaryAgent: null,
      focusAgent: soleAgent,
    };
  }

  // 2. Agent-to-agent oversight DM (ALWAYS dual avatars + `A ↔ B` title to distinguish at a glance from Boss 1v1 DMs).
  if (agentParticipants.length >= 2) {
    const ownerAgents = agentParticipants.filter(isOwnerParticipant);
    const nonOwnerAgents = agentParticipants.filter((p) => !isOwnerParticipant(p));
    const [first, second] =
      ownerAgents.length >= 1 && nonOwnerAgents.length >= 1
        ? [ownerAgents[0], nonOwnerAgents[0]]
        : agentParticipants;

    return {
      title: `${formatShortDualParticipantName(first, agentAvatarIndex)} ↔ ${formatShortDualParticipantName(second, agentAvatarIndex)}`,
      badge: '旁观',
      avatarMode: 'dual',
      primaryAgent: first,
      secondaryAgent: second,
      focusAgent: null,
    };
  }

  // Fallback when participants list is empty: strip redundant leading prefixes (`我 ↔`, `<user> ↔`, `星期五 ↔`) from raw title.
  const userLabel = channel.participants.find((p) => p.kind === 'user')?.label?.trim() || '';
  let stripped = channel.title
    .trim()
    .replace(/^我\s*↔\s*/, '')
    .replace(/^星期五\s*↔\s*/, '')
    .replace(/\s*↔\s*星期五$/, '')
    .trim();
  if (userLabel && stripped.startsWith(`${userLabel}`)) {
    const afterUser = stripped.slice(userLabel.length).replace(/^\s*↔\s*/, '').trim();
    if (afterUser && afterUser !== stripped) {
      stripped = afterUser;
    }
  }

  return {
    title: stripped || channel.title,
    badge: null,
    avatarMode: 'user',
    primaryAgent: null,
    secondaryAgent: null,
    focusAgent: null,
  };
}

/** Resolves the canonical owning peerId for a project group or DM channel (used by sidebar grouping, offline lock, and visible unread aggregation). */
export function resolveChannelOwnerNodeId(channel: GroupChannelSummary): string {
  if (isProjectGroupChannel(channel)) {
    const target = resolveProjectChannelTarget(channel);
    return normalizePeerId(target?.nodeId ?? channel.projectNodeId);
  }
  const display = resolveChannelDisplay(channel);
  const peer =
    display.focusAgent
    ?? display.primaryAgent
    ?? channel.participants.find((participant) => participant.kind !== 'user');
  if (peer?.nodeId) {
    return normalizePeerId(peer.nodeId);
  }
  const parsedDm = parseCanonicalDmChannelId(channel.id);
  if (parsedDm) {
    for (const key of parsedDm) {
      const agentKey = parseCanonicalAgentKey(key);
      if (agentKey?.peerId) {
        return normalizePeerId(agentKey.peerId);
      }
    }
  }
  return normalizePeerId(undefined);
}

/**
 * Strips raw Markdown syntax (`**`, `__`, `` ` ``, `#`, `>`, `~~`, links/images, fenced blocks,
 * and dangling truncated markers) from a single-line sidebar preview string while preserving
 * natural prose and underscored identifiers (e.g. `task_management`).
 */
export function stripMarkdownForPreview(text: string | null | undefined): string {
  if (!text) return '';
  let out = text
    // Strip fenced code block markers while keeping inner snippet text
    .replace(/```[a-zA-Z0-9_-]*\s*/g, '')
    // Markdown images ![alt](url) -> alt or [图片]
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt.trim() ? alt.trim() : '[图片]'))
    // Markdown links [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Line-leading headings, blockquotes, and unordered list markers
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\n)\s*[-*+]\s+/g, '$1')
    // Paired inline code spans
    .replace(/`([^`]+)`/g, '$1')
    // Paired bold / bold-italic / underline / strikethrough
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    // Single-asterisk emphasis (avoid eating bare arithmetic/wildcards with spaces around `*`)
    .replace(/(^|[\s(（【「『])\*([^\s*][^*]*?)\*(?=$|[\s.,!?;:，。！？；：)）】」』])/g, '$1$2')
    // Single-underscore emphasis only on whitespace/punctuation boundaries (never inside snake_case)
    .replace(/(^|[\s(（【「『])_([^\s_][^_]*?)_(?=$|[\s.,!?;:，。！？；：)）】」』])/g, '$1$2');

  // Remove any remaining unmatched/truncated Markdown tokens (e.g. `**双端总控...` or ``查完 `pet-ag...``)
  out = out
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/~~/g, '')
    .replace(/`/g, '')
    .replace(/(?:^|\s)#{1,6}(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)>(?=\s|$)/g, ' ');

  return out.replace(/\s+/g, ' ').trim();
}

import { useEffect, useRef } from 'react';
import { Users } from 'lucide-react';

import {
  isArchivedAgentTarget,
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  normalizeAvatarNodeId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import { isProjectGroupChannel } from '@/modules/group-chat/channelDisplay';
import { PokemonAvatar, readAvatarPokemonId } from '@/modules/group-chat/GroupChatAvatar';
import {
  FRIDAY_POKEMON,
  getPokemonAvatarForTask,
  getPokemonEasterEggTitle,
} from '@/modules/group-chat/pokemonAvatars';
import {
  ALL_MENTION_ID,
  buildOfflineRemoteNodeIdSet,
  isRemoteNodeOffline,
  resolveNodeMachineBadge,
  resolvePreferredStructuredMentionId,
} from '@/modules/group-chat/structuredMentions';
import { getTaskStatusLabel } from '@/modules/group-chat/taskMemberAggregation';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import { COORDINATOR_TASK_ID, getCurrentSelfPeerId, isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupUnassignedTaskRecord,
} from '@/shared/types';

export type MentionCandidate = {
  key: string;
  /** Structured target sent in `POST /api/group/messages` `mentions` (e.g. `agent:<peerId>:friday`, `<peerId>:task:session`, `task:<peerId>:_friday`, `all`). */
  mentionTarget: string;
  /** Human-readable display label (e.g. `任务名-会话名`, `星期五`, `所有人`). */
  insertToken: string;
  displayName: string;
  taskId: string;
  taskTitle: string;
  agentId?: string | null;
  sessionId: string | null;
  sessionLabel: string | null;
  nodeId: string;
  nodeName: string;
  nodeTag: string | null;
  mentionHandle: string;
  pokemonName: string;
  pokemonId?: number | null;
  avatarPokemonId?: number | null;
  easterEggTitle?: string | null;
  isOwner: boolean;
  isPrimaryOwner?: boolean;
  isAll?: boolean;
  status: 'busy' | 'idle' | 'offline';
  /** True when the candidate's owning remote node is currently offline (visible in `@` menu, marked 离线, non-selectable). */
  isNodeOffline?: boolean;
  disabled?: boolean;
  hint?: string;
};

export type ActiveMentionQuery = {
  /** Start index of the `@` character in the draft string. */
  start: number;
  /** End index (equal to caret position). */
  end: number;
  /** Characters typed after `@` up to the caret. */
  query: string;
};

// Allow single spaces inside `@query` so multi-word names like `@Win 验收 2 号` keep the menu open,
// while rejecting leading spaces (`@ `), double spaces, newlines, or sentence punctuation.
const ACTIVE_MENTION_REGEX =
  /(?:^|[\s(（[【,，。:：;；])@((?:[^\s@,，。:：;；!?！？)）\]】]+(?: [^\s@,，。:：;；!?！？)）\]】]+)* ?)?)$/;

/** Detects an active `@query` mention trigger immediately preceding the caret. */
export function findActiveMentionQuery(text: string, caretPos: number): ActiveMentionQuery | null {
  const safeCaret = Math.max(0, Math.min(text.length, caretPos));
  const beforeCaret = text.slice(0, safeCaret);
  const match = ACTIVE_MENTION_REGEX.exec(beforeCaret);
  if (!match) return null;
  const query = match[1] ?? '';
  const atIndex = beforeCaret.length - query.length - 1;
  if (atIndex < 0 || beforeCaret[atIndex] !== '@') return null;
  return {
    start: atIndex,
    end: safeCaret,
    query,
  };
}

/** Formats mention display label uniformly as `任务名-会话名` (or `任务名` when no distinct session label exists). */
export function formatMentionDisplayName(
  taskTitle?: string | null,
  sessionLabel?: string | null,
  taskId?: string | null,
): string {
  const cleanTask = taskTitle?.trim() || taskId?.trim() || '成员';
  const cleanSession = sessionLabel?.trim();
  if (!cleanSession || cleanSession === cleanTask) {
    return cleanTask;
  }
  if (
    cleanSession.startsWith(`${cleanTask} ·`)
    || cleanSession.startsWith(`${cleanTask}-`)
    || cleanSession.startsWith(`${cleanTask} `)
  ) {
    return cleanSession;
  }
  return `${cleanTask}-${cleanSession}`;
}

function statusRank(status: MentionCandidate['status']): number {
  if (status === 'busy') return 2;
  if (status === 'idle') return 1;
  return 0;
}

function resolveNodeDisplayName(
  nodeId: string,
  explicitName: string | null | undefined,
  nodes: readonly GroupMemberNodeStatus[],
): string {
  const trimmed = explicitName?.trim();
  if (trimmed) return trimmed;
  const matched = nodes.find((node) => normalizePeerId(node.nodeId) === nodeId);
  if (matched?.nodeName?.trim()) return matched.nodeName.trim();
  return isLocalNode(nodeId) ? '本机' : nodeId;
}

function buildFallbackFridayCandidate(options: {
  nodeId: string;
  nodeName?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  sessionLabel?: string | null;
  authoritativeName?: string | null;
  status?: MentionCandidate['status'];
  avatarPokemonId?: number | null;
  isPrimaryOwner?: boolean;
  isNodeOffline?: boolean;
  nodes: readonly GroupMemberNodeStatus[];
}): MentionCandidate {
  const nodeId = normalizePeerId(options.nodeId);
  const nodeName = resolveNodeDisplayName(nodeId, options.nodeName, options.nodes);
  const nodeTag = resolveNodeMachineBadge(nodeId, nodeName, options.nodes);
  const cleanAgentId = options.agentId?.trim() || null;
  const cleanSessionId = options.sessionId?.trim() || null;
  const cleanSessionLabel = options.sessionLabel?.trim() || null;
  const cleanAuthName = options.authoritativeName?.trim() || null;
  const displayName = cleanAuthName || formatMentionDisplayName('星期五', cleanSessionLabel, COORDINATOR_TASK_ID);
  const mentionTarget = resolvePreferredStructuredMentionId({
    nodeId,
    taskId: COORDINATOR_TASK_ID,
    agentId: cleanAgentId,
    sessionId: cleanSessionId,
  });
  const key = cleanSessionId
    ? `${nodeId}:${COORDINATOR_TASK_ID}:${cleanSessionId}`
    : cleanAgentId
      ? `${nodeId}:agent:${cleanAgentId}`
      : `${nodeId}:${COORDINATOR_TASK_ID}:primary`;
  const pokemon = getPokemonAvatarForTask(
    COORDINATOR_TASK_ID,
    nodeId,
    displayName,
    cleanSessionId,
    options.avatarPokemonId,
  );
  const isNodeOffline = Boolean(options.isNodeOffline);
  const status = isNodeOffline ? 'offline' : (options.status ?? 'idle');

  return {
    key,
    mentionTarget,
    insertToken: displayName,
    displayName,
    taskId: COORDINATOR_TASK_ID,
    taskTitle: '星期五',
    agentId: cleanAgentId,
    sessionId: cleanSessionId,
    sessionLabel: cleanSessionLabel,
    nodeId,
    nodeName,
    nodeTag,
    mentionHandle: `@${displayName}`,
    pokemonName: pokemon.name,
    pokemonId: pokemon.id,
    avatarPokemonId: options.avatarPokemonId ?? null,
    easterEggTitle: getPokemonEasterEggTitle(pokemon.id),
    isOwner: true,
    isPrimaryOwner: options.isPrimaryOwner,
    status,
    ...(isNodeOffline ? { isNodeOffline: true, disabled: true } : {}),
    hint: isNodeOffline
      ? `${nodeName} · 离线（暂无法唤醒）`
      : isLocalNode(nodeId) && !cleanSessionId
        ? '总管 · 可唤醒统筹'
        : `${nodeName} · ${getTaskStatusLabel(status)}`,
  };
}

/**
 * Builds context-aware mention candidates with purely structured mention IDs:
 * - Project group (`project:*`): includes explicit `@所有人` (`all`), matches each owner participant
 *   strictly by `(nodeId, agentId/sessionId)` (never mapping remote Friday to local), and emits structured IDs.
 * - DM channel: lists that DM's participants (preserving exact `nodeId` for remote Friday) + local Friday fallback.
 * - Main group (`group`): lists per-node `_friday` candidates (including remote & sessionless coordinators)
 *   followed by all other session members & unassigned tasks with structured IDs (`agent:` > `memberId` > `task:`).
 */
export function buildMentionCandidates(options: {
  activeChannel: GroupChannelSummary;
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  nodes?: readonly GroupMemberNodeStatus[];
}): MentionCandidate[] {
  const { activeChannel, members, unassignedTasks, agentAvatarIndex, nodes = [] } = options;
  const selfPeerId = getCurrentSelfPeerId();
  const offlineRemoteNodeIds = buildOfflineRemoteNodeIdSet(nodes);

  const decorateOfflineCandidate = (candidate: MentionCandidate): MentionCandidate => {
    if (candidate.isAll) return candidate;
    const nodeOffline = isRemoteNodeOffline(candidate.nodeId, offlineRemoteNodeIds);
    if (!nodeOffline) return candidate;
    return {
      ...candidate,
      status: 'offline',
      isNodeOffline: true,
      disabled: true,
      hint: `${candidate.nodeName} · 离线（暂无法唤醒）`,
    };
  };

  const sessionByKey = new Map<string, MentionCandidate>();
  const bestByTaskKey = new Map<string, MentionCandidate>();
  const fridayCandidates: MentionCandidate[] = [];
  const fridaySeenKeys = new Set<string>();
  const fridaySeenAgentKeys = new Set<string>();
  const fridayNodesCovered = new Set<string>();
  const fridayPrimaryStatusByNode = new Map<string, MentionCandidate['status']>();

  const recordFridayStatus = (nodeId: string, status: MentionCandidate['status']) => {
    const prev = fridayPrimaryStatusByNode.get(nodeId);
    if (!prev || statusRank(status) > statusRank(prev)) {
      fridayPrimaryStatusByNode.set(nodeId, status);
    }
  };

  for (const member of members) {
    const taskId = member.taskId?.trim();
    if (!taskId) continue;
    const nodeId = normalizePeerId(member.nodeId, selfPeerId);
    const isOwner = member.role === 'owner' || taskId === COORDINATOR_TASK_ID;
    const isAlive = Boolean(member.alive);
    const isBusy = isAlive && Boolean(member.busy);
    const status: MentionCandidate['status'] = isBusy ? 'busy' : isAlive ? 'idle' : 'offline';
    const sessionId = member.sessionId?.trim() || null;
    const sessionLabel = member.sessionLabel?.trim() || null;
    const nodeName = resolveNodeDisplayName(nodeId, member.nodeName, nodes);
    const nodeTag = resolveNodeMachineBadge(nodeId, nodeName, nodes);
    const taskTitle = isOwner ? '星期五' : (member.taskTitle?.trim() || taskId);
    const explicitAgentId = member.agentId?.trim() || null;
    if (
      isArchivedAgentTarget(
        {
          nodeId,
          agentId: explicitAgentId,
          taskId,
          sessionId,
          memberId: member.memberId,
        },
        agentAvatarIndex,
      )
    ) {
      continue;
    }
    const authMeta = lookupAuthoritativeAgentMeta(
      { nodeId, agentId: explicitAgentId, taskId, sessionId },
      agentAvatarIndex,
    );
    const resolvedAgentId = explicitAgentId || authMeta?.id?.trim() || null;
    const displayName = authMeta?.name?.trim() || formatMentionDisplayName(taskTitle, sessionLabel, taskId);
    const explicitAvatarId =
      lookupAuthoritativeAvatarPokemonId(
        { nodeId, agentId: resolvedAgentId, taskId, sessionId },
        agentAvatarIndex,
      )
      ?? readAvatarPokemonId(
        member as GroupMemberRecord & { avatarPokemonId?: number | null },
      );
    const pokemon = getPokemonAvatarForTask(taskId, nodeId, displayName, sessionId, explicitAvatarId);
    const memberId = member.memberId?.trim() || (sessionId ? `${nodeId}:${taskId}:${sessionId}` : `task:${nodeId}:${taskId}`);
    const mentionTarget = resolvePreferredStructuredMentionId({
      nodeId,
      taskId,
      agentId: explicitAgentId,
      mentionId: member.mentionId,
      memberId,
      sessionId,
      authMeta: explicitAgentId ? authMeta : null,
    });

    const candidate: MentionCandidate = {
      key: memberId,
      mentionTarget,
      insertToken: displayName,
      displayName,
      taskId,
      taskTitle,
      agentId: resolvedAgentId,
      sessionId,
      sessionLabel,
      nodeId,
      nodeName,
      nodeTag,
      mentionHandle: member.mentionHandle || `@${displayName}`,
      pokemonName: pokemon.name,
      pokemonId: pokemon.id,
      avatarPokemonId: explicitAvatarId,
      easterEggTitle: getPokemonEasterEggTitle(pokemon.id),
      isOwner,
      status,
      hint: `${nodeName} · ${getTaskStatusLabel(status)}`,
    };

    if (isOwner) {
      recordFridayStatus(nodeId, status);
      const fridayKey = sessionId
        ? `${nodeId}:${taskId}:${sessionId}`
        : resolvedAgentId
          ? `${nodeId}:agent:${resolvedAgentId}`
          : memberId;
      if (!fridaySeenKeys.has(fridayKey)) {
        fridaySeenKeys.add(fridayKey);
        if (resolvedAgentId) fridaySeenAgentKeys.add(`${nodeId}:${resolvedAgentId}`);
        fridayNodesCovered.add(nodeId);
        fridayCandidates.push(candidate);
      }
      continue;
    }

    const sessionKey = sessionId ? `${nodeId}:${taskId}:${sessionId}` : memberId;
    if (!sessionByKey.has(sessionKey)) {
      sessionByKey.set(sessionKey, candidate);
    }
    const taskKey = `${nodeId}:${taskId}`;
    const existingTaskBest = bestByTaskKey.get(taskKey);
    if (!existingTaskBest || statusRank(status) > statusRank(existingTaskBest.status)) {
      bestByTaskKey.set(taskKey, candidate);
    }
  }

  // Merge sessionless local/remote coordinators from authoritative `/api/agents?scope=all`.
  if (agentAvatarIndex?.metaByAgentId && agentAvatarIndex.metaByAgentId.size > 0) {
    for (const meta of agentAvatarIndex.metaByAgentId.values()) {
      const cleanId = meta.id?.trim();
      if (!cleanId || meta.status === 'archived') continue;
      const cleanRole = meta.role?.trim() || '';
      const isOwner = cleanRole
        ? cleanRole === '总控'
        : (cleanId === COORDINATOR_TASK_ID || meta.primaryProjectId === COORDINATOR_TASK_ID);
      if (!isOwner) continue;
      const normNode = normalizeAvatarNodeId(meta.nodeId);
      const cleanSessionId = meta.sessionId?.trim() || null;
      const agentKey = `${normNode}:${cleanId}`;
      const sessionKey = cleanSessionId ? `${normNode}:${COORDINATOR_TASK_ID}:${cleanSessionId}` : '';
      if (fridaySeenAgentKeys.has(agentKey)) continue;
      if (sessionKey && fridaySeenKeys.has(sessionKey)) continue;
      if (!cleanSessionId && fridayNodesCovered.has(normNode)) continue;

      const isAlive = Boolean(meta.alive);
      const isBusy = isAlive && Boolean(meta.busy);
      const status: MentionCandidate['status'] = isBusy ? 'busy' : isAlive ? 'idle' : 'offline';
      recordFridayStatus(normNode, status);

      const candidate = buildFallbackFridayCandidate({
        nodeId: normNode,
        nodeName: meta.nodeName,
        agentId: cleanId,
        sessionId: cleanSessionId,
        sessionLabel: meta.name && meta.name !== '星期五' ? meta.name : null,
        authoritativeName: meta.name?.trim() || null,
        status,
        avatarPokemonId: meta.avatarPokemonId,
        nodes,
      });
      fridaySeenKeys.add(candidate.key);
      fridaySeenAgentKeys.add(agentKey);
      fridayNodesCovered.add(normNode);
      fridayCandidates.push(candidate);
    }
  }

  const unassignedCandidates: MentionCandidate[] = [];
  for (const task of unassignedTasks) {
    const taskId = task.taskId?.trim();
    if (!taskId) continue;
    const nodeId = normalizePeerId(task.nodeId, selfPeerId);
    const isOwner = task.role === 'owner' || taskId === COORDINATOR_TASK_ID;
    const nodeName = resolveNodeDisplayName(nodeId, task.nodeName, nodes);

    if (isOwner) {
      if (!fridayNodesCovered.has(nodeId)) {
        const authMeta = lookupAuthoritativeAgentMeta(
          { nodeId, taskId: COORDINATOR_TASK_ID },
          agentAvatarIndex,
        );
        const candidate = buildFallbackFridayCandidate({
          nodeId,
          nodeName,
          agentId: authMeta?.id?.trim() || null,
          authoritativeName: authMeta?.name?.trim() || null,
          status: 'offline',
          isPrimaryOwner: isLocalNode(nodeId, selfPeerId),
          isNodeOffline: isRemoteNodeOffline(nodeId, offlineRemoteNodeIds),
          nodes,
        });
        fridaySeenKeys.add(candidate.key);
        fridayNodesCovered.add(nodeId);
        fridayCandidates.push(candidate);
      }
      continue;
    }

    const taskKey = `${nodeId}:${taskId}`;
    if (bestByTaskKey.has(taskKey)) continue;
    const nodeTag = resolveNodeMachineBadge(nodeId, nodeName, nodes);
    const taskTitle = task.taskTitle?.trim() || taskId;
    const explicitAvatarId = lookupAuthoritativeAvatarPokemonId(
      { nodeId, taskId },
      agentAvatarIndex,
    );
    const pokemon = getPokemonAvatarForTask(taskId, nodeId, taskTitle, null, explicitAvatarId);
    const candidate: MentionCandidate = {
      key: taskKey,
      mentionTarget: `task:${nodeId}:${taskId}`,
      insertToken: taskTitle,
      displayName: taskTitle,
      taskId,
      taskTitle,
      sessionId: null,
      sessionLabel: null,
      nodeId,
      nodeName,
      nodeTag,
      mentionHandle: task.mentionHandle || `@${taskTitle}`,
      pokemonName: pokemon.name,
      pokemonId: pokemon.id,
      avatarPokemonId: explicitAvatarId,
      easterEggTitle: getPokemonEasterEggTitle(pokemon.id),
      isOwner: false,
      status: 'offline',
      hint: `${nodeName} · 休眠`,
    };
    bestByTaskKey.set(taskKey, candidate);
    unassignedCandidates.push(candidate);
  }

  const localOwnerAuthMeta = lookupAuthoritativeAgentMeta(
    { nodeId: selfPeerId, taskId: COORDINATOR_TASK_ID },
    agentAvatarIndex,
  );
  const localPrimaryFriday = buildFallbackFridayCandidate({
    nodeId: selfPeerId,
    agentId: localOwnerAuthMeta?.id?.trim() || null,
    authoritativeName: localOwnerAuthMeta?.name?.trim() || null,
    status: fridayPrimaryStatusByNode.get(selfPeerId) ?? 'idle',
    avatarPokemonId: lookupAuthoritativeAvatarPokemonId(
      { nodeId: selfPeerId, taskId: COORDINATOR_TASK_ID },
      agentAvatarIndex,
    ),
    isPrimaryOwner: true,
    nodes,
  });

  const matchOwnerCandidate = (
    nodeId: string,
    participantAgentId: string | null,
    sessionId: string | null,
    participantNodeName?: string | null,
    participantSessionLabel?: string | null,
    participantAvatarId?: number | null,
    participantLabel?: string | null,
  ): MentionCandidate => {
    const authMeta = lookupAuthoritativeAgentMeta(
      { nodeId, agentId: participantAgentId, taskId: COORDINATOR_TASK_ID, sessionId },
      agentAvatarIndex,
    );
    const effectiveAgentId = participantAgentId || authMeta?.id?.trim() || null;
    const effectiveSessionId = sessionId || authMeta?.sessionId?.trim() || null;
    const cleanParticipantLabel = participantLabel?.trim() || null;
    const resolvedOwnerName =
      authMeta?.name?.trim()
      || (cleanParticipantLabel && cleanParticipantLabel !== COORDINATOR_TASK_ID && cleanParticipantLabel !== '星期五'
        ? cleanParticipantLabel
        : null);

    const matchedFriday =
      (effectiveAgentId
        ? fridayCandidates.find((item) => item.nodeId === nodeId && item.agentId === effectiveAgentId)
        : undefined)
      ?? (effectiveSessionId
        ? fridayCandidates.find((item) => item.nodeId === nodeId && item.sessionId === effectiveSessionId)
        : undefined)
      ?? fridayCandidates.find((item) => item.nodeId === nodeId);

    if (matchedFriday) {
      if (resolvedOwnerName && resolvedOwnerName !== matchedFriday.displayName) {
        return {
          ...matchedFriday,
          displayName: resolvedOwnerName,
          insertToken: resolvedOwnerName,
          mentionHandle: `@${resolvedOwnerName}`,
        };
      }
      return matchedFriday;
    }

    return buildFallbackFridayCandidate({
      nodeId,
      nodeName: participantNodeName || authMeta?.nodeName,
      agentId: effectiveAgentId,
      sessionId: effectiveSessionId,
      sessionLabel: participantSessionLabel || (authMeta?.name && authMeta.name !== '星期五' ? authMeta.name : null),
      authoritativeName: resolvedOwnerName,
      status: fridayPrimaryStatusByNode.get(nodeId) ?? 'idle',
      avatarPokemonId: participantAvatarId ?? authMeta?.avatarPokemonId ?? null,
      isPrimaryOwner: isLocalNode(nodeId, selfPeerId) && !effectiveSessionId && !effectiveAgentId,
      isNodeOffline: isRemoteNodeOffline(nodeId, offlineRemoteNodeIds),
      nodes,
    });
  };

  if (isProjectGroupChannel(activeChannel)) {
    const allCandidate: MentionCandidate = {
      key: ALL_MENTION_ID,
      mentionTarget: ALL_MENTION_ID,
      insertToken: '所有人',
      displayName: '所有人',
      taskId: ALL_MENTION_ID,
      taskTitle: '所有人',
      sessionId: null,
      sessionLabel: null,
      nodeId: selfPeerId,
      nodeName: '项目群',
      nodeTag: null,
      mentionHandle: '@所有人',
      pokemonName: FRIDAY_POKEMON.name,
      pokemonId: null,
      avatarPokemonId: null,
      easterEggTitle: null,
      isOwner: false,
      isAll: true,
      status: 'idle',
      hint: '通知本项目群全部成员',
    };

    const projectCandidates: MentionCandidate[] = [];
    const addedKeys = new Set<string>();

    for (const participant of activeChannel.participants) {
      if (participant.kind === 'user') continue;
      const nodeId = normalizePeerId(participant.nodeId, selfPeerId);
      const taskId = participant.taskId?.trim() || '';
      const isOwner = participant.kind === 'owner' || taskId === COORDINATOR_TASK_ID;
      const sessionId = participant.sessionId?.trim() || null;
      const participantWithMeta = participant as typeof participant & {
        agentId?: string | null;
        avatarPokemonId?: number | null;
      };
      const participantAgentId = participantWithMeta.agentId?.trim() || null;
      if (
        isArchivedAgentTarget(
          {
            nodeId,
            agentId: participantAgentId,
            taskId: isOwner ? COORDINATOR_TASK_ID : taskId,
            sessionId,
            key: participant.key,
          },
          agentAvatarIndex,
        )
      ) {
        continue;
      }

      if (isOwner) {
        const candidate = matchOwnerCandidate(
          nodeId,
          participantAgentId,
          sessionId,
          participant.nodeName,
          participant.sessionLabel,
          readAvatarPokemonId(participantWithMeta),
          participant.label,
        );
        if (!addedKeys.has(candidate.key)) {
          addedKeys.add(candidate.key);
          projectCandidates.push(candidate);
        }
        continue;
      }

      if (!taskId) continue;
      const authMeta = lookupAuthoritativeAgentMeta(
        { nodeId, agentId: participantAgentId, taskId, sessionId },
        agentAvatarIndex,
      );
      const effectiveSessionId = sessionId || authMeta?.sessionId?.trim() || null;
      const matchedBySession = effectiveSessionId
        ? (sessionByKey.get(`${nodeId}:${taskId}:${effectiveSessionId}`)
          ?? Array.from(sessionByKey.values()).find(
            (candidate) =>
              candidate.nodeId === nodeId
              && candidate.sessionId?.toLowerCase() === effectiveSessionId.toLowerCase(),
          ))
        : undefined;
      // When a participant has an explicit `agentId`, never steal a sibling's session via `bestByTaskKey`.
      const matched = participantAgentId
        ? matchedBySession
        : (matchedBySession ?? bestByTaskKey.get(`${nodeId}:${taskId}`));

      if (matched) {
        const displayOverride = !participantAgentId ? matched.displayName : (authMeta?.name?.trim() || matched.displayName);
        const preferredTarget = participantAgentId
          ? `agent:${nodeId}:${participantAgentId}`
          : matched.mentionTarget;
        const resolvedCandidate: MentionCandidate =
          displayOverride !== matched.displayName || preferredTarget !== matched.mentionTarget
            ? {
                ...matched,
                mentionTarget: preferredTarget,
                agentId: participantAgentId ?? matched.agentId,
                displayName: displayOverride,
                insertToken: displayOverride,
                mentionHandle: `@${displayOverride}`,
              }
            : matched;
        if (!addedKeys.has(resolvedCandidate.key)) {
          addedKeys.add(resolvedCandidate.key);
          projectCandidates.push(resolvedCandidate);
        }
      } else {
        const taskTitle = participant.taskTitle?.trim() || participant.label || taskId;
        const sessionLabel = participant.sessionLabel?.trim() || null;
        const displayName =
          authMeta?.name?.trim()
          || (participantAgentId ? (participant.label?.trim() || sessionLabel || participantAgentId) : formatMentionDisplayName(taskTitle, sessionLabel, taskId));
        const targetKey = effectiveSessionId
          ? `${nodeId}:${taskId}:${effectiveSessionId}`
          : participantAgentId
            ? `${nodeId}:agent:${participantAgentId}`
            : `${nodeId}:${taskId}`;
        if (addedKeys.has(targetKey)) continue;
        addedKeys.add(targetKey);
        const nodeName = resolveNodeDisplayName(nodeId, participant.nodeName, nodes);
        const nodeTag = resolveNodeMachineBadge(nodeId, nodeName, nodes);
        const participantAvatarId =
          lookupAuthoritativeAvatarPokemonId(
            { nodeId, agentId: participantAgentId, taskId, sessionId: effectiveSessionId },
            agentAvatarIndex,
          )
          ?? readAvatarPokemonId(participantWithMeta);
        const pokemon = getPokemonAvatarForTask(taskId, nodeId, displayName, effectiveSessionId, participantAvatarId);
        projectCandidates.push({
          key: targetKey,
          mentionTarget: resolvePreferredStructuredMentionId({
            nodeId,
            taskId,
            agentId: participantAgentId,
            sessionId: effectiveSessionId,
          }),
          insertToken: displayName,
          displayName,
          taskId,
          taskTitle,
          agentId: participantAgentId,
          sessionId: effectiveSessionId,
          sessionLabel,
          nodeId,
          nodeName,
          nodeTag,
          mentionHandle: `@${displayName}`,
          pokemonName: pokemon.name,
          pokemonId: pokemon.id,
          avatarPokemonId: participantAvatarId,
          easterEggTitle: getPokemonEasterEggTitle(pokemon.id),
          isOwner: false,
          status: 'offline',
          hint: `${nodeName} · ${getTaskStatusLabel('offline')}`,
        });
      }
    }

    const sortedMembers = projectCandidates.map(decorateOfflineCandidate).sort((a, b) => {
      if (Boolean(a.disabled) !== Boolean(b.disabled)) return a.disabled ? 1 : -1;
      if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
      const diff = statusRank(b.status) - statusRank(a.status);
      if (diff !== 0) return diff;
      return a.displayName.localeCompare(b.displayName, 'zh-CN');
    });

    return [allCandidate, ...sortedMembers];
  }

  if (activeChannel.kind === 'dm') {
    const dmCandidates: MentionCandidate[] = [];
    const addedKeys = new Set<string>();
    let addedOwner = false;

    for (const participant of activeChannel.participants) {
      if (participant.kind === 'user' || !participant.taskId) continue;
      const nodeId = normalizePeerId(participant.nodeId, selfPeerId);
      const isOwner = participant.kind === 'owner' || participant.taskId === COORDINATOR_TASK_ID;
      const participantWithMeta = participant as typeof participant & {
        agentId?: string | null;
        avatarPokemonId?: number | null;
      };
      const participantAgentId = participantWithMeta.agentId?.trim() || null;
      if (
        isArchivedAgentTarget(
          {
            nodeId,
            agentId: participantAgentId,
            taskId: isOwner ? COORDINATOR_TASK_ID : participant.taskId,
            sessionId: participant.sessionId?.trim() || null,
            key: participant.key,
          },
          agentAvatarIndex,
        )
      ) {
        continue;
      }

      if (isOwner) {
        const ownerCandidate = matchOwnerCandidate(
          nodeId,
          participantAgentId,
          participant.sessionId?.trim() || null,
          participant.nodeName,
          participant.sessionLabel,
          readAvatarPokemonId(participantWithMeta),
          participant.label,
        );
        if (!addedKeys.has(ownerCandidate.key)) {
          addedKeys.add(ownerCandidate.key);
          dmCandidates.push(ownerCandidate);
          addedOwner = true;
        }
        continue;
      }

      const authMeta = lookupAuthoritativeAgentMeta(
        { nodeId, agentId: participantAgentId, taskId: participant.taskId, sessionId: participant.sessionId },
        agentAvatarIndex,
      );
      const sessionId = participant.sessionId?.trim() || authMeta?.sessionId?.trim() || null;
      const matched = sessionId
        ? sessionByKey.get(`${nodeId}:${participant.taskId}:${sessionId}`)
        : participantAgentId
          ? undefined
          : bestByTaskKey.get(`${nodeId}:${participant.taskId}`);

      if (matched) {
        const displayOverride = !participantAgentId ? matched.displayName : (authMeta?.name?.trim() || matched.displayName);
        const preferredTarget = participantAgentId
          ? `agent:${nodeId}:${participantAgentId}`
          : matched.mentionTarget;
        const resolvedCandidate: MentionCandidate =
          displayOverride !== matched.displayName || preferredTarget !== matched.mentionTarget
            ? {
                ...matched,
                mentionTarget: preferredTarget,
                agentId: participantAgentId ?? matched.agentId,
                displayName: displayOverride,
                insertToken: displayOverride,
                mentionHandle: `@${displayOverride}`,
              }
            : matched;
        if (!addedKeys.has(resolvedCandidate.key)) {
          addedKeys.add(resolvedCandidate.key);
          dmCandidates.push(resolvedCandidate);
        }
      } else {
        const taskTitle = participant.taskTitle?.trim() || participant.label || participant.taskId;
        const sessionLabel = participant.sessionLabel?.trim() || null;
        const displayName =
          authMeta?.name?.trim()
          || (participantAgentId
            ? (participant.label?.trim() || sessionLabel || participantAgentId)
            : formatMentionDisplayName(taskTitle, sessionLabel, participant.taskId));
        const targetKey = sessionId
          ? `${nodeId}:${participant.taskId}:${sessionId}`
          : participantAgentId
            ? `${nodeId}:agent:${participantAgentId}`
            : `${nodeId}:${participant.taskId}`;
        if (addedKeys.has(targetKey)) continue;
        addedKeys.add(targetKey);
        const nodeName = resolveNodeDisplayName(nodeId, participant.nodeName, nodes);
        const nodeTag = resolveNodeMachineBadge(nodeId, nodeName, nodes);
        const participantAvatarId =
          lookupAuthoritativeAvatarPokemonId(
            { nodeId, agentId: participantAgentId, taskId: participant.taskId, sessionId },
            agentAvatarIndex,
          )
          ?? readAvatarPokemonId(participantWithMeta);
        const pokemon = getPokemonAvatarForTask(participant.taskId, nodeId, displayName, sessionId, participantAvatarId);
        dmCandidates.push({
          key: targetKey,
          mentionTarget: resolvePreferredStructuredMentionId({
            nodeId,
            taskId: participant.taskId,
            agentId: participantAgentId,
            sessionId,
          }),
          insertToken: displayName,
          displayName,
          taskId: participant.taskId,
          taskTitle,
          agentId: participantAgentId,
          sessionId,
          sessionLabel,
          nodeId,
          nodeName,
          nodeTag,
          mentionHandle: `@${displayName}`,
          pokemonName: pokemon.name,
          pokemonId: pokemon.id,
          avatarPokemonId: participantAvatarId,
          easterEggTitle: getPokemonEasterEggTitle(pokemon.id),
          isOwner: false,
          status: 'idle',
          hint: nodeName,
        });
      }
    }

    if (!addedOwner) {
      const localOwner = fridayCandidates.find((item) => isLocalNode(item.nodeId, selfPeerId)) ?? localPrimaryFriday;
      if (!addedKeys.has(localOwner.key)) {
        dmCandidates.push(localOwner);
      }
    }
    return dmCandidates.map(decorateOfflineCandidate);
  }

  // Main group (`group`): pin per-node `_friday` coordinators first (never offer `@所有人` here).
  // Paired offline remote members stay visible at the bottom marked "离线" & disabled so users understand why they cannot be woken.
  const allFridayCandidates = (
    fridayCandidates.length > 0
      ? (fridayNodesCovered.has(selfPeerId) ? fridayCandidates : [localPrimaryFriday, ...fridayCandidates])
      : [localPrimaryFriday]
  ).map(decorateOfflineCandidate);

  const pinnedFriday = allFridayCandidates
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      if (Boolean(a.item.disabled) !== Boolean(b.item.disabled)) return a.item.disabled ? 1 : -1;
      if (statusRank(a.item.status) !== statusRank(b.item.status)) {
        return statusRank(b.item.status) - statusRank(a.item.status);
      }
      const aLocal = isLocalNode(a.item.nodeId, selfPeerId);
      const bLocal = isLocalNode(b.item.nodeId, selfPeerId);
      if (aLocal !== bLocal) return aLocal ? -1 : 1;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);

  const allOthers = [
    ...Array.from(sessionByKey.values()),
    ...unassignedCandidates,
  ]
    .map(decorateOfflineCandidate)
    .sort((a, b) => {
      if (Boolean(a.disabled) !== Boolean(b.disabled)) return a.disabled ? 1 : -1;
      if (statusRank(a.status) !== statusRank(b.status)) {
        return statusRank(b.status) - statusRank(a.status);
      }
      return a.displayName.localeCompare(b.displayName);
    });

  const combined = [...pinnedFriday, ...allOthers];
  // Put all selectable online candidates ahead of disabled offline candidates.
  return [
    ...combined.filter((item) => !item.disabled),
    ...combined.filter((item) => Boolean(item.disabled)),
  ];
}

/** Fuzzy + pinyin matcher across `任务名-会话名`, taskTitle, sessionLabel, taskId, nodeName, nodeTag, and Pokémon name. */
export function filterMentionCandidates(
  candidates: MentionCandidate[],
  rawQuery: string,
): MentionCandidate[] {
  const query = rawQuery.trim();
  if (!query) return candidates;
  return candidates.filter((candidate) =>
    matchesAnyFuzzyField(
      [
        candidate.displayName,
        candidate.taskTitle,
        candidate.sessionLabel,
        candidate.taskId,
        candidate.mentionHandle,
        candidate.nodeName,
        candidate.nodeTag,
        candidate.pokemonName,
        candidate.easterEggTitle,
        candidate.isAll ? 'all' : null,
        candidate.isAll ? '全体' : null,
        candidate.isAll ? 'everyone' : null,
      ],
      query,
    ),
  );
}

type GroupChatMentionMenuProps = {
  candidates: MentionCandidate[];
  highlightedIndex: number;
  /** Raises the popover above the composer's perched top nameplate (+8px clearance) when visible. */
  hasPerchedNameplate?: boolean;
  onHighlight: (index: number) => void;
  onSelect: (candidate: MentionCandidate) => void;
};

/** Floating smart @mention autocomplete menu anchored directly above the chat composer card. */
export function GroupChatMentionMenu({
  candidates,
  highlightedIndex,
  hasPerchedNameplate = true,
  onHighlight,
  onSelect,
}: GroupChatMentionMenuProps) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const activeOption = optionRefs.current[highlightedIndex];
    if (activeOption && typeof activeOption.scrollIntoView === 'function') {
      activeOption.scrollIntoView({ block: 'nearest' });
    }
  }, [candidates.length, highlightedIndex]);

  if (candidates.length === 0) {
    return null;
  }

  const distinctNodeCount = new Set(
    candidates.filter((c) => !c.isAll).map((c) => c.nodeId),
  ).size;
  const hasMultipleNodes = distinctNodeCount > 1;

  return (
    <div
      data-testid="group-chat-mention-menu"
      data-nameplate-clearance={hasPerchedNameplate ? 'true' : 'false'}
      role="listbox"
      aria-label="提及成员列表"
      className={`absolute left-0 z-30 w-80 max-w-full overflow-hidden rounded-lg border border-border/75 bg-popover/95 p-1.5 shadow-xl backdrop-blur-md ${
        hasPerchedNameplate ? 'bottom-[calc(100%+1.75rem)]' : 'bottom-full mb-2'
      }`}
    >
      <div className="mb-1 flex items-center justify-between px-2 py-0.5 text-[10px] text-muted-foreground">
        <span>选择要 @ 的成员</span>
        <span className="font-mono">↑↓ · Enter</span>
      </div>

      <div className="max-h-60 space-y-0.5 overflow-y-auto">
        {candidates.map((candidate, index) => {
          const isDisabled = Boolean(candidate.disabled);
          const isHighlighted = !isDisabled && index === highlightedIndex;
          const isOffline = candidate.status === 'offline' || Boolean(candidate.isNodeOffline);
          const isLocalCandidate = isLocalNode(candidate.nodeId);
          const optionTestId = candidate.isAll
            ? 'mention-option-all'
            : candidate.isPrimaryOwner && isLocalCandidate
              ? 'mention-option-_friday'
              : candidate.sessionId
                ? `mention-option-${candidate.taskId}-${candidate.sessionId}`
                : !isLocalCandidate
                  ? `mention-option-${candidate.nodeId}-${candidate.taskId}${candidate.agentId ? `-${candidate.agentId}` : ''}`
                  : `mention-option-${candidate.taskId}`;
          const showNodeBadge = Boolean(
            !candidate.isAll
            && candidate.nodeTag
            && (!isLocalCandidate || hasMultipleNodes),
          );

          return (
            <button
              key={candidate.key}
              ref={(el) => {
                optionRefs.current[index] = el;
              }}
              type="button"
              role="option"
              aria-selected={isHighlighted}
              aria-disabled={isDisabled ? 'true' : undefined}
              disabled={isDisabled}
              data-testid={optionTestId}
              data-mention-target={candidate.mentionTarget}
              data-candidate-status={candidate.status}
              data-node-offline={candidate.isNodeOffline ? 'true' : 'false'}
              onMouseEnter={() => {
                if (!isDisabled) onHighlight(index);
              }}
              onMouseDown={(event) => {
                event.preventDefault();
                if (!isDisabled) {
                  onSelect(candidate);
                }
              }}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors ${
                isDisabled
                  ? 'cursor-not-allowed opacity-55 text-muted-foreground'
                  : isHighlighted
                    ? 'bg-primary/20 text-foreground ring-1 ring-inset ring-primary/40'
                    : 'text-foreground/85 hover:bg-accent/70'
              }`}
            >
              {candidate.isAll ? (
                <span
                  aria-hidden="true"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-amber-500/15 text-amber-600 dark:text-amber-300"
                >
                  <Users className="h-3.5 w-3.5" />
                </span>
              ) : (
                <span className={candidate.isNodeOffline ? 'shrink-0 grayscale' : 'shrink-0'}>
                  <PokemonAvatar
                    taskId={candidate.taskId}
                    nodeId={candidate.nodeId}
                    sessionId={candidate.sessionId}
                    avatarPokemonId={candidate.avatarPokemonId}
                    label={candidate.displayName}
                    size="sm"
                    status={candidate.status}
                  />
                </span>
              )}

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`truncate text-xs font-medium ${
                      isOffline ? 'text-muted-foreground' : 'text-foreground'
                    }`}
                  >
                    {candidate.displayName}
                  </span>
                  {candidate.isAll && (
                    <span className="shrink-0 rounded-sm bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-amber-700 dark:text-amber-300">
                      全员
                    </span>
                  )}
                  {candidate.isNodeOffline && (
                    <span
                      data-testid={`mention-option-offline-badge-${candidate.key}`}
                      className="shrink-0 rounded-sm border border-border/75 bg-muted/75 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
                    >
                      离线
                    </span>
                  )}
                  {!candidate.isAll && candidate.easterEggTitle && (
                    <span
                      data-testid={`mention-option-easter-egg-${candidate.key}`}
                      className="shrink-0 rounded-sm border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300"
                    >
                      {candidate.easterEggTitle}
                    </span>
                  )}
                  {showNodeBadge && (
                    <span
                      data-testid={`mention-option-node-badge-${candidate.key}`}
                      className="font-pixel shrink-0 rounded-sm bg-muted px-1 py-0.5 text-[8px] font-medium leading-none text-muted-foreground"
                    >
                      {candidate.nodeTag}
                    </span>
                  )}
                </div>
                <div className="truncate text-[10px] text-muted-foreground">
                  {candidate.hint || candidate.nodeName}
                </div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

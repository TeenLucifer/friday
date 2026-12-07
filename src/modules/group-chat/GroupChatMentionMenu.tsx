import { useEffect, useRef } from 'react';

import {
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import { isProjectGroupChannel } from '@/modules/group-chat/channelDisplay';
import { PokemonAvatar, readAvatarPokemonId } from '@/modules/group-chat/GroupChatAvatar';
import { getPokemonAvatarForTask } from '@/modules/group-chat/pokemonAvatars';
import { getTaskStatusLabel } from '@/modules/group-chat/taskMemberAggregation';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import { LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberRecord,
  GroupUnassignedTaskRecord,
} from '@/shared/types';

export type MentionCandidate = {
  key: string;
  /** Structured target sent in `POST /api/group/messages` `mentions` (e.g. `local:task:session` or `星期五`). */
  mentionTarget: string;
  /** Human-readable token inserted after `@` in the composer draft (e.g. `任务名-会话名` or `星期五`). */
  insertToken: string;
  displayName: string;
  taskId: string;
  taskTitle: string;
  sessionId: string | null;
  sessionLabel: string | null;
  nodeId: string;
  nodeName: string;
  mentionHandle: string;
  pokemonName: string;
  avatarPokemonId?: number | null;
  isOwner: boolean;
  isPrimaryOwner?: boolean;
  status: 'busy' | 'idle' | 'offline';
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

/** Formats mention display & insertion label uniformly as `任务名-会话名` (or `任务名` when no distinct session label exists). */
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

/**
 * Builds context-aware mention candidates:
 * - Main group: pins concrete local `_friday` sessions first (sorted `busy -> idle -> offline`, preserving
 *   input order on ties, falling back to generic `primaryFriday` only when no concrete Friday session exists),
 *   then lists ALL other session members & unassigned tasks across local + remote nodes (filtering remote
 *   `_friday` ghosts), sorted by `busy -> idle -> offline (gray avatar)`, formatted as `任务名-会话名`
 *   and carrying structured `memberId` for exact wakeup / cold-wake.
 * - DM channel: lists that DM's participants + Friday.
 */
export function buildMentionCandidates(options: {
  activeChannel: GroupChannelSummary;
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
  agentAvatarIndex?: AgentAvatarIndex | null;
}): MentionCandidate[] {
  const { activeChannel, members, unassignedTasks, agentAvatarIndex } = options;

  const sessionByKey = new Map<string, MentionCandidate>();
  const bestByTaskKey = new Map<string, MentionCandidate>();
  const fridaySessions: MentionCandidate[] = [];
  const fridaySessionKeys = new Set<string>();
  let fridayPrimaryStatus: MentionCandidate['status'] = 'idle';
  let hasFridayMember = false;

  for (const member of members) {
    const taskId = member.taskId?.trim();
    if (!taskId) continue;
    const nodeId = normalizeNodeId(member.nodeId);
    // Global single coordinator rule: ignore remote node `_friday` ghosts.
    if (taskId === '_friday' && nodeId !== LOCAL_NODE_ID) continue;

    const isOwner = member.role === 'owner' || taskId === '_friday';
    const isAlive = Boolean(member.alive);
    const isBusy = isAlive && Boolean(member.busy);
    const status: MentionCandidate['status'] = isBusy ? 'busy' : isAlive ? 'idle' : 'offline';
    const sessionId = member.sessionId?.trim() || null;
    const sessionLabel = member.sessionLabel?.trim() || null;
    const nodeName = member.nodeName?.trim() || (nodeId === LOCAL_NODE_ID ? '本机' : nodeId);
    const taskTitle = isOwner ? '星期五' : (member.taskTitle?.trim() || taskId);
    const displayName = formatMentionDisplayName(taskTitle, sessionLabel, taskId);
    const explicitAvatarId =
      lookupAuthoritativeAvatarPokemonId(
        { nodeId, taskId, sessionId },
        agentAvatarIndex,
      )
      ?? readAvatarPokemonId(
        member as GroupMemberRecord & { avatarPokemonId?: number | null },
      );
    const pokemon = getPokemonAvatarForTask(taskId, nodeId, displayName, sessionId, explicitAvatarId);
    const memberId = member.memberId?.trim() || (sessionId ? `${nodeId}:${taskId}:${sessionId}` : `${nodeId}:${taskId}`);

    const candidate: MentionCandidate = {
      key: memberId,
      mentionTarget: memberId,
      insertToken: displayName,
      displayName,
      taskId,
      taskTitle,
      sessionId,
      sessionLabel,
      nodeId,
      nodeName,
      mentionHandle: member.mentionHandle || `@${displayName}`,
      pokemonName: pokemon.name,
      avatarPokemonId: explicitAvatarId,
      isOwner,
      status,
      hint: `${nodeName} · ${getTaskStatusLabel(status)}`,
    };

    if (isOwner) {
      if (!hasFridayMember || statusRank(status) > statusRank(fridayPrimaryStatus)) {
        fridayPrimaryStatus = status;
        hasFridayMember = true;
      }
      if (sessionId) {
        const fridayKey = `${nodeId}:${taskId}:${sessionId}`;
        if (!fridaySessionKeys.has(fridayKey)) {
          fridaySessionKeys.add(fridayKey);
          fridaySessions.push(candidate);
        }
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

  const unassignedCandidates: MentionCandidate[] = [];
  for (const task of unassignedTasks) {
    const taskId = task.taskId?.trim();
    if (!taskId) continue;
    const nodeId = normalizeNodeId(task.nodeId);
    if (taskId === '_friday') continue;
    const taskKey = `${nodeId}:${taskId}`;
    if (bestByTaskKey.has(taskKey)) continue;
    const nodeName = task.nodeName?.trim() || (nodeId === LOCAL_NODE_ID ? '本机' : nodeId);
    const taskTitle = task.taskTitle?.trim() || taskId;
    const explicitAvatarId = lookupAuthoritativeAvatarPokemonId(
      { nodeId, taskId },
      agentAvatarIndex,
    );
    const pokemon = getPokemonAvatarForTask(taskId, nodeId, taskTitle, null, explicitAvatarId);
    const candidate: MentionCandidate = {
      key: taskKey,
      mentionTarget: taskKey,
      insertToken: taskTitle,
      displayName: taskTitle,
      taskId,
      taskTitle,
      sessionId: null,
      sessionLabel: null,
      nodeId,
      nodeName,
      mentionHandle: task.mentionHandle || `@${taskTitle}`,
      pokemonName: pokemon.name,
      avatarPokemonId: explicitAvatarId,
      isOwner: false,
      status: 'offline',
      hint: `${nodeName} · 休眠`,
    };
    bestByTaskKey.set(taskKey, candidate);
    unassignedCandidates.push(candidate);
  }

  // Primary Friday entry is always pinned first so `@星期五` works immediately.
  const fridayPokemon = getPokemonAvatarForTask('_friday', LOCAL_NODE_ID, '星期五');
  const primaryFriday: MentionCandidate = {
    key: `${LOCAL_NODE_ID}:_friday:primary`,
    mentionTarget: '星期五',
    insertToken: '星期五',
    displayName: '星期五',
    taskId: '_friday',
    taskTitle: '星期五',
    sessionId: null,
    sessionLabel: null,
    nodeId: LOCAL_NODE_ID,
    nodeName: '本机',
    mentionHandle: '@星期五',
    pokemonName: fridayPokemon.name,
    isOwner: true,
    isPrimaryOwner: true,
    status: fridayPrimaryStatus,
    hint: '群主 · 可唤醒统筹',
  };

  if (isProjectGroupChannel(activeChannel)) {
    const projectCandidates: MentionCandidate[] = [];
    const addedKeys = new Set<string>();

    for (const participant of activeChannel.participants) {
      if (participant.kind === 'user') continue;
      const nodeId = normalizeNodeId(participant.nodeId);
      const taskId = participant.taskId?.trim() || '';
      const isOwner = participant.kind === 'owner' || taskId === '_friday';
      const sessionId = participant.sessionId?.trim() || null;

      if (isOwner) {
        const matchedFriday = sessionId
          ? fridaySessions.find((item) => item.sessionId === sessionId)
          : fridaySessions[0];
        const candidate = matchedFriday ?? primaryFriday;
        if (!addedKeys.has(candidate.key)) {
          addedKeys.add(candidate.key);
          projectCandidates.push(candidate);
        }
        continue;
      }

      if (!taskId) continue;
      const participantWithMeta = participant as typeof participant & {
        agentId?: string | null;
        avatarPokemonId?: number | null;
      };
      const participantAgentId = participantWithMeta.agentId?.trim() || null;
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
        const resolvedCandidate: MentionCandidate = displayOverride !== matched.displayName
          ? { ...matched, displayName: displayOverride, insertToken: displayOverride, mentionHandle: `@${displayOverride}` }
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
        const nodeName = participant.nodeName || (nodeId === LOCAL_NODE_ID ? '本机' : nodeId);
        const participantAvatarId =
          lookupAuthoritativeAvatarPokemonId(
            { nodeId, agentId: participantAgentId, taskId, sessionId: effectiveSessionId },
            agentAvatarIndex,
          )
          ?? readAvatarPokemonId(participantWithMeta);
        const pokemon = getPokemonAvatarForTask(taskId, nodeId, displayName, effectiveSessionId, participantAvatarId);
        projectCandidates.push({
          key: targetKey,
          mentionTarget: effectiveSessionId
            ? `${nodeId}:${taskId}:${effectiveSessionId}`
            : participantAgentId
              ? `agent:${nodeId}:${participantAgentId}`
              : `${nodeId}:${taskId}`,
          insertToken: displayName,
          displayName,
          taskId,
          taskTitle,
          sessionId: effectiveSessionId,
          sessionLabel,
          nodeId,
          nodeName,
          mentionHandle: `@${displayName}`,
          pokemonName: pokemon.name,
          avatarPokemonId: participantAvatarId,
          isOwner: false,
          status: 'offline',
          hint: `${nodeName} · ${getTaskStatusLabel('offline')}`,
        });
      }
    }

    return projectCandidates.sort((a, b) => {
      if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
      const diff = statusRank(b.status) - statusRank(a.status);
      if (diff !== 0) return diff;
      return a.displayName.localeCompare(b.displayName, 'zh-CN');
    });
  }

  if (activeChannel.kind === 'dm') {
    const dmCandidates: MentionCandidate[] = [];
    const addedKeys = new Set<string>();
    let addedFriday = false;

    for (const participant of activeChannel.participants) {
      if (participant.kind === 'user' || !participant.taskId) continue;
      const nodeId = normalizeNodeId(participant.nodeId);
      const isOwner = participant.kind === 'owner' || participant.taskId === '_friday';
      if (isOwner) {
        if (!addedFriday) {
          dmCandidates.push(primaryFriday);
          addedFriday = true;
        }
        continue;
      }

      const participantWithMeta = participant as typeof participant & {
        agentId?: string | null;
        avatarPokemonId?: number | null;
      };
      const participantAgentId = participantWithMeta.agentId?.trim() || null;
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
        const resolvedCandidate: MentionCandidate = displayOverride !== matched.displayName
          ? { ...matched, displayName: displayOverride, insertToken: displayOverride, mentionHandle: `@${displayOverride}` }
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
        const nodeName = participant.nodeName || (nodeId === LOCAL_NODE_ID ? '本机' : nodeId);
        const participantAvatarId =
          lookupAuthoritativeAvatarPokemonId(
            { nodeId, agentId: participantAgentId, taskId: participant.taskId, sessionId },
            agentAvatarIndex,
          )
          ?? readAvatarPokemonId(participantWithMeta);
        const pokemon = getPokemonAvatarForTask(participant.taskId, nodeId, displayName, sessionId, participantAvatarId);
        dmCandidates.push({
          key: targetKey,
          mentionTarget: sessionId
            ? `${nodeId}:${participant.taskId}:${sessionId}`
            : participantAgentId
              ? `agent:${nodeId}:${participantAgentId}`
              : `${nodeId}:${participant.taskId}`,
          insertToken: displayName,
          displayName,
          taskId: participant.taskId,
          taskTitle,
          sessionId,
          sessionLabel,
          nodeId,
          nodeName,
          mentionHandle: `@${displayName}`,
          pokemonName: pokemon.name,
          avatarPokemonId: participantAvatarId,
          isOwner: false,
          status: 'idle',
          hint: nodeName,
        });
      }
    }

    if (!addedFriday) {
      dmCandidates.push(primaryFriday);
    }
    return dmCandidates;
  }

  // Main group: pin concrete local `_friday` sessions first (busy -> idle -> offline, keeping input order on ties);
  // only fall back to the generic virtual `primaryFriday` entry when `_friday` has no concrete sessions.
  const pinnedFriday = fridaySessions.length > 0
    ? fridaySessions
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => {
        if (statusRank(a.item.status) !== statusRank(b.item.status)) {
          return statusRank(b.item.status) - statusRank(a.item.status);
        }
        return a.idx - b.idx;
      })
      .map((entry) => entry.item)
    : [primaryFriday];

  const allOthers = [
    ...Array.from(sessionByKey.values()),
    ...unassignedCandidates,
  ].sort((a, b) => {
    if (statusRank(a.status) !== statusRank(b.status)) {
      return statusRank(b.status) - statusRank(a.status);
    }
    return a.displayName.localeCompare(b.displayName);
  });

  return [...pinnedFriday, ...allOthers];
}

/** Fuzzy + pinyin matcher across `任务名-会话名`, taskTitle, sessionLabel, taskId, nodeName, and Pokémon name. */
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
        candidate.pokemonName,
      ],
      query,
    ),
  );
}

type GroupChatMentionMenuProps = {
  candidates: MentionCandidate[];
  highlightedIndex: number;
  onHighlight: (index: number) => void;
  onSelect: (candidate: MentionCandidate) => void;
};

/** Floating smart @mention autocomplete menu anchored directly above the chat composer card. */
export function GroupChatMentionMenu({
  candidates,
  highlightedIndex,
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

  return (
    <div
      data-testid="group-chat-mention-menu"
      role="listbox"
      aria-label="提及成员列表"
      className="absolute bottom-full left-0 z-30 mb-2 w-80 max-w-full overflow-hidden rounded-lg border border-border/75 bg-popover/95 p-1.5 shadow-xl backdrop-blur-md"
    >
      <div className="mb-1 flex items-center justify-between px-2 py-0.5 text-[10px] text-muted-foreground">
        <span>选择要 @ 的成员</span>
        <span className="font-mono">↑↓ · Enter</span>
      </div>

      <div className="max-h-60 space-y-0.5 overflow-y-auto">
        {candidates.map((candidate, index) => {
          const isHighlighted = index === highlightedIndex;
          const isOffline = candidate.status === 'offline';
          const optionTestId = candidate.isPrimaryOwner
            ? 'mention-option-_friday'
            : candidate.sessionId
              ? `mention-option-${candidate.taskId}-${candidate.sessionId}`
              : `mention-option-${candidate.taskId}`;

          return (
            <button
              key={candidate.key}
              ref={(el) => {
                optionRefs.current[index] = el;
              }}
              type="button"
              role="option"
              aria-selected={isHighlighted}
              data-testid={optionTestId}
              data-mention-target={candidate.mentionTarget}
              data-candidate-status={candidate.status}
              onMouseEnter={() => onHighlight(index)}
              onMouseDown={(event) => {
                // Prevent textarea blur before selection completes.
                event.preventDefault();
                onSelect(candidate);
              }}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors ${
                isHighlighted
                  ? 'bg-primary/20 text-foreground ring-1 ring-inset ring-primary/40'
                  : 'text-foreground/85 hover:bg-accent/70'
              }`}
            >
              <PokemonAvatar
                taskId={candidate.taskId}
                nodeId={candidate.nodeId}
                sessionId={candidate.sessionId}
                avatarPokemonId={candidate.avatarPokemonId}
                label={candidate.displayName}
                size="sm"
                status={candidate.status}
              />

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`truncate text-xs font-medium ${
                      isOffline ? 'text-muted-foreground' : 'text-foreground'
                    }`}
                  >
                    {candidate.displayName}
                  </span>
                  {candidate.isOwner && (
                    <span className="shrink-0 rounded-sm bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-amber-700 dark:text-amber-300">
                      群主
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

import { memo, useMemo } from 'react';
import { WifiOff } from 'lucide-react';

import {
  isArchivedAgentTarget,
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import { formatOwnerDisplayName, isProjectGroupChannel } from '@/modules/group-chat/channelDisplay';
import { PokemonAvatar, readAvatarPokemonId } from '@/modules/group-chat/GroupChatAvatar';
import {
  getPokemonAvatarById,
  getPokemonAvatarForTask,
  getPokemonEasterEggTitle,
} from '@/modules/group-chat/pokemonAvatars';
import { PixelChatIcon, PixelChevronsRightIcon } from '@/shared/ui';
import type { StartDmTarget } from '@/modules/group-chat/context/GroupChatContext';
import {
  getTaskStatusLabel,
  groupSessionMembersByTask,
  type SessionMemberItem,
  type TaskSessionGroup,
} from '@/modules/group-chat/taskMemberAggregation';
import { formatPlatformDisplayName, LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import type {
  GroupChannelParticipant,
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupUnassignedTaskRecord,
} from '@/shared/types';

type GroupChatMembersSidebarProps = {
  activeChannel?: GroupChannelSummary | null;
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
  nodes: GroupMemberNodeStatus[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  isLoading: boolean;
  onStartDm: (target: StartDmTarget) => Promise<GroupChannelSummary | null>;
  onOpenTerminal?: (session: SessionMemberItem) => void;
  onFocusTask: (taskId: string, nodeId?: string) => void;
  onCollapse?: () => void;
};

function normalizeParticipantNode(nodeId?: string | null): string {
  return normalizeNodeId(nodeId);
}

type ParticipantWithAgentMeta = GroupChannelParticipant & {
  agentId?: string | null;
  memberRole?: string | null;
  avatarPokemonId?: number | null;
};

function matchLiveMemberForParticipant(
  participant: GroupChannelParticipant,
  members: GroupMemberRecord[],
  resolvedSessionId?: string | null,
): GroupMemberRecord | null {
  const pMeta = participant as ParticipantWithAgentMeta;
  const pNode = normalizeParticipantNode(participant.nodeId);
  const pAgentId = pMeta.agentId?.trim() || '';
  const pTaskId = participant.taskId?.trim() || '';
  const pSessionId = (resolvedSessionId?.trim() || participant.sessionId?.trim() || '').toLowerCase();

  if (pSessionId) {
    const bySession = members.find(
      (m) =>
        normalizeParticipantNode(m.nodeId) === pNode
        && (m.sessionId?.trim() || '').toLowerCase() === pSessionId,
    );
    if (bySession) return bySession;
  }

  // When a participant has an explicit `agentId` (e.g. a newly created PM with `sessionId: null`),
  // NEVER fall back to matching by `taskId` — otherwise it steals a sibling project member's live session!
  if (pAgentId) {
    return null;
  }

  if (pTaskId) {
    const sameTask = members.filter(
      (m) => normalizeParticipantNode(m.nodeId) === pNode && m.taskId === pTaskId,
    );
    if (sameTask.length > 0) {
      const rank = (m: GroupMemberRecord) => (m.alive && m.busy ? 2 : m.alive ? 1 : 0);
      return [...sameTask].sort((a, b) => rank(b) - rank(a))[0] ?? null;
    }
  }

  return null;
}

function buildProjectParticipantItems(
  channel: GroupChannelSummary,
  members: GroupMemberRecord[],
  agentAvatarIndex?: AgentAvatarIndex | null,
): SessionMemberItem[] {
  const items: SessionMemberItem[] = [];
  const seen = new Set<string>();

  for (const participant of channel.participants) {
    if (participant.kind === 'user') continue;
    const pMeta = participant as ParticipantWithAgentMeta;
    const nodeId = normalizeParticipantNode(participant.nodeId);
    const agentId = pMeta.agentId?.trim() || null;
    const memberRole = pMeta.memberRole?.trim() || null;
    const rawTaskId = participant.taskId?.trim() || participant.key;
    if (
      isArchivedAgentTarget(
        {
          nodeId,
          agentId,
          taskId: rawTaskId,
          sessionId: participant.sessionId,
          key: participant.key,
        },
        agentAvatarIndex,
      )
    ) {
      continue;
    }
    const authMeta = lookupAuthoritativeAgentMeta(
      {
        nodeId,
        agentId,
        taskId: rawTaskId,
        sessionId: participant.sessionId,
      },
      agentAvatarIndex,
    );
    const candidateSessionId = participant.sessionId?.trim() || authMeta?.sessionId?.trim() || null;
    const matched = matchLiveMemberForParticipant(participant, members, candidateSessionId);
    const sessionId = candidateSessionId || matched?.sessionId?.trim() || null;
    const taskId = matched?.taskId?.trim() || rawTaskId;
    const dedupeKey = agentId
      ? `${nodeId}:agent:${agentId}`
      : sessionId
        ? `${nodeId}:${taskId}:${sessionId}`
        : `${nodeId}:${taskId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const isOwner =
      participant.kind === 'owner'
      || taskId === '_friday'
      || matched?.role === 'owner';
    const isAlive = Boolean(matched?.alive);
    const isBusy = isAlive && Boolean(matched?.busy);
    const status: SessionMemberItem['status'] = isBusy ? 'busy' : isAlive ? 'idle' : 'offline';
    const taskTitle = isOwner
      ? '星期五'
      : (participant.taskTitle?.trim() || matched?.taskTitle?.trim() || participant.label?.trim() || taskId);
    const sessionLabel = participant.sessionLabel?.trim() || matched?.sessionLabel?.trim() || null;
    const displayName = isOwner
      ? formatOwnerDisplayName(sessionLabel)
      : (authMeta?.name?.trim() || participant.label?.trim() || sessionLabel || taskTitle);
    const nodeName =
      matched?.nodeName?.trim()
      || participant.nodeName?.trim()
      || (nodeId === LOCAL_NODE_ID ? '本机' : nodeId);
    const memberId =
      matched?.memberId?.trim()
      || (sessionId ? `${nodeId}:${taskId}:${sessionId}` : `${nodeId}:${taskId}`);

    items.push({
      key: dedupeKey,
      memberId,
      agentId,
      memberRole,
      nodeId,
      nodeName,
      taskId,
      taskTitle,
      sessionId,
      provider: matched?.provider ?? null,
      repos: matched?.repos ?? [],
      displayName,
      isOwner,
      isUnassignedTask: !sessionId,
      status,
      alive: isAlive,
      busy: isBusy,
    });
  }

  const statusRank = (status: SessionMemberItem['status']) =>
    status === 'busy' ? 2 : status === 'idle' ? 1 : 0;
  const isPmItem = (item: SessionMemberItem) => item.memberRole?.toLowerCase() === 'pm';

  return items.sort((a, b) => {
    const aIsPm = isPmItem(a);
    const bIsPm = isPmItem(b);
    if (aIsPm !== bIsPm) return aIsPm ? -1 : 1;
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    const diff = statusRank(b.status) - statusRank(a.status);
    if (diff !== 0) return diff;
    return a.displayName.localeCompare(b.displayName, 'zh-CN');
  });
}

const MAC_NODE_TAG_REGEX = /mac|darwin|macbook|imac/i;
const WIN_NODE_TAG_REGEX = /(?:^|[^a-z])win(?:dows)?|\b(?:desktop|laptop)-[a-z0-9-]+/i;

/** Formats a symmetric compact machine tag (`Mac` / `Win` / `Linux` / truncated hostname) preferring real `platform`. */
export function formatCompactNodeTag(
  nodeId: string,
  nodeName: string,
  nodes: readonly GroupMemberNodeStatus[] = [],
): string | null {
  const normalizedId = normalizeParticipantNode(nodeId);
  const matchedNode = nodes.find((node) => normalizeParticipantNode(node.nodeId) === normalizedId);
  if (matchedNode?.platform) {
    return formatPlatformDisplayName(matchedNode.platform, normalizedId !== LOCAL_NODE_ID);
  }
  const rawName = nodeName.trim();
  const matchedNodeName = matchedNode?.nodeName?.trim() || '';
  const effectiveName = !rawName || rawName === '本机' || rawName === normalizedId
    ? (matchedNodeName || rawName)
    : rawName;

  const probe = `${effectiveName} ${matchedNodeName} ${normalizedId}`;
  if (MAC_NODE_TAG_REGEX.test(probe)) return 'Mac';
  if (WIN_NODE_TAG_REGEX.test(probe)) return 'Win';

  if (effectiveName && effectiveName !== '本机' && effectiveName !== LOCAL_NODE_ID) {
    return effectiveName.length > 8 ? `${effectiveName.slice(0, 8)}…` : effectiveName;
  }

  if (normalizedId === LOCAL_NODE_ID && typeof navigator !== 'undefined') {
    const ua = `${navigator.platform || ''} ${navigator.userAgent || ''}`;
    if (/mac|iphone|ipad|ipod/i.test(ua)) return 'Mac';
    if (/(?:^|[^a-z])win/i.test(ua)) return 'Win';
    return null;
  }

  return normalizedId === LOCAL_NODE_ID ? null : normalizedId.slice(0, 8);
}

/** Right column of the 3-column IM workspace showing flat, compact task-grouped session members (QQ/Discord style). */
export const GroupChatMembersSidebar = memo(function GroupChatMembersSidebar({
  activeChannel = null,
  members,
  unassignedTasks,
  nodes,
  agentAvatarIndex,
  isLoading,
  onStartDm,
  onOpenTerminal,
  onFocusTask,
  onCollapse,
}: GroupChatMembersSidebarProps) {
  const isProjectGroup = Boolean(activeChannel && isProjectGroupChannel(activeChannel));
  const roster = useMemo(
    () => (isProjectGroup ? null : groupSessionMembersByTask(members, unassignedTasks, agentAvatarIndex)),
    [agentAvatarIndex, isProjectGroup, members, unassignedTasks],
  );
  const projectMembers = useMemo(
    () => (isProjectGroup && activeChannel ? buildProjectParticipantItems(activeChannel, members, agentAvatarIndex) : []),
    [activeChannel, agentAvatarIndex, isProjectGroup, members],
  );
  const projectOnlineCount = useMemo(
    () => projectMembers.filter((item) => item.status !== 'offline').length,
    [projectMembers],
  );
  const avatarIdBySessionKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const member of members) {
      const avatarId = readAvatarPokemonId(member as GroupMemberRecord & { avatarPokemonId?: number | null });
      if (avatarId === null) continue;
      const nid = normalizeParticipantNode(member.nodeId);
      const sid = member.sessionId?.trim();
      if (sid) map.set(`${nid}:${member.taskId}:${sid}`, avatarId);
      if (member.memberId?.trim()) map.set(member.memberId.trim(), avatarId);
      if (!map.has(`${nid}:${member.taskId}`)) map.set(`${nid}:${member.taskId}`, avatarId);
    }
    if (activeChannel) {
      for (const participant of activeChannel.participants) {
        const pMeta = participant as ParticipantWithAgentMeta;
        const avatarId = readAvatarPokemonId(pMeta);
        if (avatarId === null) continue;
        const nid = normalizeParticipantNode(participant.nodeId);
        const pAgentId = pMeta.agentId?.trim();
        if (pAgentId) {
          map.set(`${nid}:agent:${pAgentId}`, avatarId);
        }
        const sid = participant.sessionId?.trim();
        if (sid && participant.taskId) {
          map.set(`${nid}:${participant.taskId}:${sid}`, avatarId);
        }
        if (!pAgentId && participant.taskId) {
          map.set(`${nid}:${participant.taskId}`, avatarId);
        }
      }
    }
    return map;
  }, [activeChannel, members]);
  const resolveSessionAvatarId = (session: SessionMemberItem): number | null => {
    const nid = normalizeParticipantNode(session.nodeId);
    const authoritative = lookupAuthoritativeAvatarPokemonId(
      { nodeId: nid, agentId: session.agentId, taskId: session.taskId, sessionId: session.sessionId },
      agentAvatarIndex,
    );
    if (authoritative !== null) return authoritative;
    if (session.agentId) {
      const byAgent = avatarIdBySessionKey.get(`${nid}:agent:${session.agentId}`);
      if (byAgent !== undefined) return byAgent;
    }
    if (session.sessionId) {
      const bySession = avatarIdBySessionKey.get(`${nid}:${session.taskId}:${session.sessionId}`);
      if (bySession !== undefined) return bySession;
    }
    if (session.memberId) {
      const byMemberId = avatarIdBySessionKey.get(session.memberId);
      if (byMemberId !== undefined) return byMemberId;
    }
    if (session.agentId) return null;
    return avatarIdBySessionKey.get(`${nid}:${session.taskId}`) ?? null;
  };
  const offlineNodes = useMemo(() => nodes.filter((node) => !node.reachable), [nodes]);

  const handleStartSessionDm = (session: SessionMemberItem) => {
    const dmTarget: StartDmTarget = !session.sessionId && session.agentId
      ? {
          toMemberId: `agent:${session.nodeId}:${session.agentId}`,
          toTaskId: session.taskId,
          toNodeId: session.nodeId,
        }
      : {
          ...(session.memberId ? { toMemberId: session.memberId } : {}),
          toTaskId: session.taskId,
          toNodeId: session.nodeId,
          ...(session.sessionId ? { toSessionId: session.sessionId } : {}),
        };
    void onStartDm(dmTarget);
  };

  const handleOpenSessionTerminal = (session: SessionMemberItem) => {
    if (onOpenTerminal) {
      onOpenTerminal(session);
    } else {
      onFocusTask(session.taskId, session.nodeId);
    }
  };

  const renderSessionRow = (session: SessionMemberItem) => {
    const isOffline = session.status === 'offline';
    const statusLabel = getTaskStatusLabel(session.status);
    const providerTag = session.provider ? session.provider.toUpperCase() : null;
    const sessionAvatarId = resolveSessionAvatarId(session);
    const resolvedPokemon =
      getPokemonAvatarById(sessionAvatarId)
      ?? getPokemonAvatarForTask(session.taskId, session.nodeId, session.displayName, session.sessionId);
    const easterEggTitle = getPokemonEasterEggTitle(resolvedPokemon.id);
    const rowTitle = [
      session.displayName,
      session.taskTitle !== session.displayName ? session.taskTitle : null,
      easterEggTitle,
      statusLabel,
      providerTag,
      session.nodeName,
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <div
        key={session.key}
        data-testid={`chat-member-row-${session.nodeId}-${session.taskId}-${session.sessionId || 'task'}`}
        data-member-id={session.memberId ?? ''}
        data-member-status={session.status}
        title={rowTitle}
        className="group relative flex items-center gap-1 rounded-lg px-1.5 py-0.5 transition-colors hover:bg-accent/70"
      >
        <button
          type="button"
          aria-label={`打开 ${session.displayName} 终端`}
          title={`${rowTitle} · 点击打开终端`}
          onClick={() => handleOpenSessionTerminal(session)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/50"
        >
          <span aria-hidden="true" className="shrink-0">
            <PokemonAvatar
              taskId={session.taskId}
              nodeId={session.nodeId}
              sessionId={session.sessionId}
              avatarPokemonId={sessionAvatarId}
              label={session.displayName}
              size="xs"
              status={session.status}
            />
          </span>

          <div className="flex min-w-0 flex-1 items-center gap-1">
            <span
              className={`truncate text-xs leading-tight ${
                isOffline
                  ? 'font-normal text-muted-foreground'
                  : 'font-medium text-foreground'
              }`}
            >
              {session.displayName}
            </span>
            {easterEggTitle && (
              <span
                data-testid={`member-easter-egg-badge-${session.nodeId}-${session.taskId}-${session.sessionId || 'task'}`}
                className="shrink-0 rounded-sm border border-amber-500/30 bg-amber-500/15 px-1 py-0.5 text-[9px] font-semibold leading-none text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300"
              >
                {easterEggTitle}
              </span>
            )}
          </div>
        </button>

        <div className="flex shrink-0 items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          <button
            type="button"
            aria-label={`与 ${session.displayName} 单聊`}
            title="发起单聊"
            onClick={(event) => {
              event.stopPropagation();
              handleStartSessionDm(session);
            }}
            className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <PixelChatIcon className="h-3 w-3" />
          </button>
        </div>
      </div>
    );
  };

  const renderTaskGroup = (group: TaskSessionGroup) => {
    const nodeTag = formatCompactNodeTag(group.nodeId, group.nodeName, nodes);

    return (
      <section
        key={group.key}
        data-testid={`chat-member-task-group-${group.nodeId}-${group.taskId}`}
        className="space-y-0.5"
      >
        <div
          className="flex items-center justify-between gap-1 px-2 py-1 text-[11px]"
          title={`${group.taskTitle} · ${group.nodeName}`}
        >
          <span
            className={`truncate font-semibold ${
              group.hasActiveSession ? 'text-muted-foreground/90' : 'text-muted-foreground/65'
            }`}
          >
            {group.taskTitle}
          </span>
          {nodeTag && (
            <span
              className={`shrink-0 font-normal text-muted-foreground/65 ${
                /^[A-Za-z0-9._-]+$/.test(nodeTag) ? 'font-pixel text-[9px]' : 'text-[10px]'
              }`}
            >
              {nodeTag}
            </span>
          )}
        </div>

        {group.allSessions.map(renderSessionRow)}
      </section>
    );
  };

  const renderProjectMemberRow = (session: SessionMemberItem) => {
    const isOffline = session.status === 'offline';
    const isPm = session.memberRole?.toLowerCase() === 'pm';
    const statusLabel = getTaskStatusLabel(session.status);
    const nodeTag = formatCompactNodeTag(session.nodeId, session.nodeName, nodes);
    const providerTag = session.provider ? session.provider.toUpperCase() : null;
    const sessionAvatarId = resolveSessionAvatarId(session);
    const resolvedPokemon =
      getPokemonAvatarById(sessionAvatarId)
      ?? getPokemonAvatarForTask(session.taskId, session.nodeId, session.displayName, session.sessionId);
    const easterEggTitle = getPokemonEasterEggTitle(resolvedPokemon.id);
    const rowTitle = [
      session.displayName,
      isPm ? 'PM' : null,
      easterEggTitle,
      statusLabel,
      providerTag,
      session.nodeName,
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <div
        key={session.key}
        data-testid={`chat-member-row-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
        data-member-id={session.memberId ?? ''}
        data-member-status={session.status}
        title={rowTitle}
        className="group relative flex items-center gap-1 rounded-lg px-1.5 py-0.5 transition-colors hover:bg-accent/70"
      >
        <button
          type="button"
          aria-label={`打开 ${session.displayName} 终端`}
          title={`${rowTitle} · 点击打开终端`}
          onClick={() => handleOpenSessionTerminal(session)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/50"
        >
          <span aria-hidden="true" className="shrink-0">
            <PokemonAvatar
              taskId={session.taskId}
              nodeId={session.nodeId}
              sessionId={session.sessionId}
              avatarPokemonId={sessionAvatarId}
              label={session.displayName}
              size="xs"
              status={session.status}
            />
          </span>

          <div className="flex min-w-0 flex-1 items-center gap-1">
            <span
              className={`truncate text-xs leading-tight ${
                isOffline
                  ? 'font-normal text-muted-foreground'
                  : 'font-medium text-foreground'
              }`}
            >
              {session.displayName}
            </span>
            {isPm && (
              <span
                data-testid={`project-member-pm-badge-${session.agentId || session.taskId}`}
                className="shrink-0 rounded bg-amber-500/20 px-1 py-0.5 text-[9px] font-semibold uppercase leading-none text-amber-600 dark:text-amber-300"
              >
                PM
              </span>
            )}
            {easterEggTitle && (
              <span
                data-testid={`member-easter-egg-badge-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
                className="shrink-0 rounded-sm border border-amber-500/30 bg-amber-500/15 px-1 py-0.5 text-[9px] font-semibold leading-none text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300"
              >
                {easterEggTitle}
              </span>
            )}
            {nodeTag && (
              <span
                className={`shrink-0 text-muted-foreground/70 ${
                  /^[A-Za-z0-9._-]+$/.test(nodeTag) ? 'font-pixel text-[8px]' : 'text-[9px]'
                }`}
              >
                {nodeTag}
              </span>
            )}
          </div>
        </button>

        <div className="flex shrink-0 items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          <button
            type="button"
            aria-label={`与 ${session.displayName} 单聊`}
            title="发起单聊"
            onClick={(event) => {
              event.stopPropagation();
              handleStartSessionDm(session);
            }}
            className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <PixelChatIcon className="h-3 w-3" />
          </button>
        </div>
      </div>
    );
  };

  return (
    <aside
      data-testid="group-chat-members-sidebar"
      data-members-scope={isProjectGroup ? 'project' : 'global'}
      aria-label={isProjectGroup ? '项目群成员面板' : '在线成员面板'}
      className="flex h-full w-[204px] shrink-0 flex-col border-l border-border/60 bg-card/45"
    >
      <header className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-border/60 px-2.5">
        {isProjectGroup ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              data-testid="project-group-members-heading"
              className="truncate text-xs font-semibold text-foreground"
            >
              项目群成员 ({projectMembers.length})
            </span>
            {projectOnlineCount > 0 && (
              <span
                data-testid="chat-members-online-count"
                className="inline-flex shrink-0 items-center gap-0.5 rounded-sm bg-muted px-1 py-0.5 text-[10px] text-muted-foreground"
              >
                <span className="font-pixel text-[9px] tabular-nums">{projectOnlineCount}</span>
                <span>在线</span>
              </span>
            )}
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="text-xs font-semibold text-foreground">成员</span>
            <span
              data-testid="chat-members-online-count"
              className="inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
            >
              <span className="font-pixel text-[9px] tabular-nums">{roster?.onlineSessionCount ?? 0}</span>
              {' '}
              <span>在线</span>
            </span>
          </div>
        )}
        {onCollapse && (
          <button
            type="button"
            data-testid="group-chat-members-sidebar-collapse"
            aria-label="收起群成员"
            title="收起群成员"
            onClick={onCollapse}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <PixelChevronsRightIcon className="h-3.5 w-3.5" />
          </button>
        )}
      </header>

      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-1.5 pb-2.5 pt-1">
        {isProjectGroup ? (
          projectMembers.length > 0 ? (
            <div data-testid="project-members-list" className="space-y-0.5">
              {projectMembers.map(renderProjectMemberRow)}
            </div>
          ) : (
            <div className="px-2 py-6 text-center text-[11px] text-muted-foreground">
              {isLoading ? '正在加载项目群成员…' : '该项目群暂无成员'}
            </div>
          )
        ) : roster && roster.allGroups.length > 0 ? (
          <div data-testid="members-flat-list" className="space-y-1.5">
            {roster.allGroups.map((group, index) => (
              <div key={group.key} className="space-y-1.5">
                {index > 0 && <div aria-hidden="true" className="friday-pixel-divider my-1" />}
                {renderTaskGroup(group)}
              </div>
            ))}
          </div>
        ) : (
          <div className="px-2 py-6 text-center text-[11px] text-muted-foreground">
            {isLoading ? '正在查询实时成员…' : '暂无活跃成员'}
          </div>
        )}
      </div>

      {offlineNodes.length > 0 && (
        <div className="border-t border-border/50 bg-muted/30 px-2.5 py-1.5 text-[10px] text-muted-foreground">
          {offlineNodes.map((node) => (
            <div key={node.nodeId} className="flex items-center gap-1.5 truncate">
              <WifiOff className="h-3 w-3 shrink-0 text-amber-500" />
              <span className="truncate">{node.nodeName} 暂未连通</span>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
});

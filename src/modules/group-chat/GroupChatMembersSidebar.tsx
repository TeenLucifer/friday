import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  MessageSquare,
  Terminal,
  UserMinus,
} from 'lucide-react';

import {
  isArchivedAgentTarget,
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  type AgentAvatarIndex,
  type AuthoritativeAgentMeta,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  formatOwnerDisplayName,
  isArchivedProjectChannel,
  isProjectGroupChannel,
  resolveProjectChannelTarget,
} from '@/modules/group-chat/channelDisplay';
import {
  ChatConfirmActionModal,
  type ChatConfirmActionSpec,
} from '@/modules/group-chat/ChatContextActionModals';
import { AgentNeedsYouBadge } from '@/modules/group-chat/components/AgentNeedsYouBadge';
import {
  ChatAgentQuickCard,
  type ChatAgentQuickCardTarget,
} from '@/modules/group-chat/components/ChatAgentQuickCard';
import { captureComposerFocusSnapshot } from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import {
  findMatchingAgentRecord,
  usePublishedAgentsSnapshot,
} from '@/modules/group-chat/chatContextMenuHelpers';
import { useTasksSafe } from '@/modules/group-chat/useTasksSafe';
import {
  useGroupChatOptional,
  type StartDmTarget,
} from '@/modules/group-chat/context/GroupChatContext';
import { PokemonAvatar, readAvatarPokemonId } from '@/modules/group-chat/GroupChatAvatar';
import {
  getPokemonAvatarForTask,
  getPokemonEasterEggTitle,
} from '@/modules/group-chat/pokemonAvatars';
import type { DmPersonalContextInfo } from '@/modules/group-chat/GroupChatHeader';
import type { OpenMessageTerminalTarget } from '@/modules/group-chat/GroupChatMessageCard';
import {
  GroupChatProjectFilesPanel,
  type ProjectFilesRootItem,
} from '@/modules/group-chat/GroupChatProjectFilesPanel';
import {
  GroupChatSearchPanel,
  type SearchSenderOption,
} from '@/modules/group-chat/GroupChatSearchPanel';
import {
  buildOfflineRemoteNodeIdSet,
  isRemoteNodeOffline,
  type ResolveStructuredMentionContext,
} from '@/modules/group-chat/structuredMentions';
import {
  getTaskStatusLabel,
  taskStatusRank,
  type SessionMemberItem,
} from '@/modules/group-chat/taskMemberAggregation';
import { useNodes } from '@/modules/nodes';
import type { TaskContextDirectoryTarget } from '@/modules/tasks';
import { api } from '@/shared/api';
import {
  aggregateNeedsYouItems,
  getNeedsYouItemsForAgent,
  useNeedsYouQuotaSnapshot,
} from '@/shared/needsYouAggregation';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  formatPlatformDisplayName,
  getCurrentSelfPeerId,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import type {
  GroupChannelParticipant,
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupUnassignedTaskRecord,
  WorkbenchNodeInfo,
} from '@/shared/types';
import {
  AppContextMenu,
  PixelChatIcon,
  PixelPinIcon,
  PixelPinOffIcon,
  PixelTerminalIcon,
  useContextMenu,
  type ContextMenuItem,
} from '@/shared/ui';
import {
  readPersistedBooleanMap,
  writePersistedBooleanMap,
} from '@/shared/utils';

export const CHAT_MEMBERS_SIDEBAR_WIDTH_STORAGE_KEY = 'friday.v3.chat.membersSidebarWidth';
export const CHAT_MEMBERS_NODE_EXPANDED_STORAGE_KEY = 'friday.v3.chat.membersNodeExpanded';
export const DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH = 260;
export const MIN_CHAT_MEMBERS_SIDEBAR_WIDTH = 220;
export const MAX_CHAT_MEMBERS_SIDEBAR_WIDTH = 420;
const KEYBOARD_RESIZE_STEP = 12;

function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH;
  return Math.min(
    MAX_CHAT_MEMBERS_SIDEBAR_WIDTH,
    Math.max(MIN_CHAT_MEMBERS_SIDEBAR_WIDTH, Math.round(width)),
  );
}

function readPersistedSidebarWidth(): number {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH;
    }
    const raw = window.localStorage.getItem(CHAT_MEMBERS_SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH;
    return clampSidebarWidth(parsed);
  } catch {
    return DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH;
  }
}

function writePersistedSidebarWidth(width: number): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      CHAT_MEMBERS_SIDEBAR_WIDTH_STORAGE_KEY,
      String(clampSidebarWidth(width)),
    );
  } catch {
    // Ignore storage quota, private-mode, or test environment errors.
  }
}

export type GroupChatRightSidebarTab = 'members' | 'info' | 'files' | 'search';

type GroupChatMembersSidebarProps = {
  activeChannel?: GroupChannelSummary | null;
  channelTitle?: string;
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
  nodes: GroupMemberNodeStatus[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  agentParticipants?: readonly GroupChannelParticipant[];
  isLoading: boolean;
  isOwnerOffline?: boolean;
  isActiveDmPinned?: boolean;
  dmPersonalContext?: DmPersonalContextInfo | null;
  isDmPersonalDirActive?: boolean;
  onStartDm: (target: StartDmTarget) => Promise<GroupChannelSummary | null>;
  onOpenTerminal?: (session: SessionMemberItem) => void;
  onOpenMessageTerminal?: (target: OpenMessageTerminalTarget & { agentId?: string | null }) => void;
  onOpenAgentQuickCard?: (target: ChatAgentQuickCardTarget) => void;
  onToggleChannelPin?: (channelId: string) => void;
  onToggleRepoDrawer?: (target: { name: string; path: string; nodeId?: string }) => void;
  onOpenProjectAvatarPicker?: () => void;
  onMentionMember?: (session: SessionMemberItem) => void;
  onFocusTask: (taskId: string, nodeId?: string) => void;
  onCollapse?: () => void;
  activeTab?: GroupChatRightSidebarTab;
  onActiveTabChange?: (tab: GroupChatRightSidebarTab) => void;
  selectedFilesRootPath?: string | null;
  onSelectedFilesRootPathChange?: (path: string | null) => void;
  onInsertFileReference?: (filePath: string) => void;
  onOpenTaskFile?: (filePath: string, nodeId: string) => void;
  onOpenProjectFilesRoot?: (target: TaskContextDirectoryTarget) => void;
  onOpenAdHocFilesRoot?: (root: ProjectFilesRootItem) => void;
  adHocFilesRoot?: ProjectFilesRootItem | null;
  /** Embedded search props (replaces standalone GroupChatSearchPanel drawer). */
  searchInitialQuery?: string;
  searchFocusToken?: number;
  searchSenderOptions?: readonly SearchSenderOption[];
  mentionContext?: ResolveStructuredMentionContext;
  onJumpToSearchMessage?: (msgUid: string) => void | Promise<unknown>;
  /** Whether the hosting GroupChat Dockview tab is currently active (guards global Escape shortcut). */
  isPanelActive?: boolean;
  isComposerReadOnly?: boolean;
};

function normalizeParticipantNode(nodeId?: string | null): string {
  return normalizePeerId(nodeId);
}

type ParticipantWithAgentMeta = GroupChannelParticipant & {
  agentId?: string | null;
  memberRole?: string | null;
  avatarPokemonId?: number | null;
};

type MemberRecordWithMeta = GroupMemberRecord & {
  agentId?: string | null;
  avatarPokemonId?: number | null;
};

type GlobalNodeMemberGroup = {
  nodeId: string;
  nodeName: string;
  platformBadge: string;
  isRemote: boolean;
  isOffline: boolean;
  members: SessionMemberItem[];
  onlineCount: number;
};

function matchLiveMemberForParticipant(
  participant: GroupChannelParticipant,
  members: GroupMemberRecord[],
  resolvedSessionId?: string | null,
): GroupMemberRecord | null {
  const pMeta = participant as ParticipantWithAgentMeta;
  const pNode = normalizeParticipantNode(participant.nodeId);
  const pAgentId = extractParticipantAgentId(pMeta) || '';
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

  // Match by `(nodeId, agentId)` when `sessionId` was stripped from `participants_json` in v3.1.0,
  // while still NEVER falling back to bare `taskId` for an explicit `agentId` (prevents stealing sibling sessions).
  if (pAgentId) {
    const pAgentLower = pAgentId.toLowerCase();
    const sameAgent = members.filter((m) => {
      const mAgentId = (m as MemberRecordWithMeta).agentId?.trim().toLowerCase() || '';
      return normalizeParticipantNode(m.nodeId) === pNode && mAgentId === pAgentLower;
    });
    if (sameAgent.length > 0) {
      const rank = (m: GroupMemberRecord) => (m.alive && m.busy ? 2 : m.alive ? 1 : 0);
      return [...sameAgent].sort((a, b) => rank(b) - rank(a))[0] ?? null;
    }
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

function extractParticipantAgentId(participant: ParticipantWithAgentMeta): string | null {
  const explicit = participant.agentId?.trim();
  if (explicit) return explicit;
  const key = participant.key?.trim() || '';
  if (key.startsWith('agent:')) {
    const parts = key.split(':');
    if (parts.length === 3 && parts[2]?.trim()) {
      return parts[2].trim();
    }
  }
  return null;
}

function buildProjectParticipantItems(
  channel: GroupChannelSummary,
  members: GroupMemberRecord[],
  agentAvatarIndex?: AgentAvatarIndex | null,
): SessionMemberItem[] {
  const isArchivedProject = isArchivedProjectChannel(channel);
  const items: SessionMemberItem[] = [];
  const seen = new Set<string>();

  for (const participant of channel.participants) {
    if (participant.kind === 'user') continue;
    const pMeta = participant as ParticipantWithAgentMeta;
    const nodeId = normalizeParticipantNode(participant.nodeId);
    const agentId = extractParticipantAgentId(pMeta);
    const memberRole = pMeta.memberRole?.trim() || null;
    const rawTaskId = participant.taskId?.trim() || participant.key;
    if (
      !isArchivedProject
      && isArchivedAgentTarget(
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
      || taskId === COORDINATOR_TASK_ID
      || matched?.role === 'owner';
    const isAlive = Boolean(matched?.alive);
    const isBusy = isAlive && Boolean(matched?.busy);
    const status: SessionMemberItem['status'] = isBusy ? 'busy' : isAlive ? 'idle' : 'offline';
    const authoritativeName = authMeta?.name?.trim() || null;
    const hydratedOwnerLabel =
      isOwner
      && participant.label?.trim()
      && participant.label.trim() !== COORDINATOR_TASK_ID
      && participant.label.trim() !== '星期五'
        ? participant.label.trim()
        : null;
    const taskTitle = isOwner
      ? (authoritativeName || hydratedOwnerLabel || '星期五')
      : (participant.taskTitle?.trim() || matched?.taskTitle?.trim() || participant.label?.trim() || taskId);
    const sessionLabel = participant.sessionLabel?.trim() || matched?.sessionLabel?.trim() || null;
    const displayName =
      authoritativeName
      || hydratedOwnerLabel
      || (isOwner
        ? formatOwnerDisplayName(sessionLabel)
        : (participant.label?.trim() || sessionLabel || taskTitle));
    const nodeName =
      matched?.nodeName?.trim()
      || participant.nodeName?.trim()
      || (isLocalNode(nodeId) ? '本机' : nodeId);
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

  const isPmItem = (item: SessionMemberItem) => item.memberRole?.toLowerCase() === 'pm';

  return items.sort((a, b) => {
    const aIsPm = isPmItem(a);
    const bIsPm = isPmItem(b);
    if (aIsPm !== bIsPm) return aIsPm ? -1 : 1;
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    const diff = taskStatusRank(b.status) - taskStatusRank(a.status);
    if (diff !== 0) return diff;
    return a.displayName.localeCompare(b.displayName, 'zh-CN');
  });
}

const MAC_NODE_TAG_REGEX = /mac|darwin|macbook|imac/i;
const WIN_NODE_TAG_REGEX = /(?:^|[^a-z])win(?:dows)?|\b(?:desktop|laptop)-[a-z0-9-]+/i;
const LINUX_NODE_TAG_REGEX = /linux|ubuntu|debian|centos|arch|fedora|wsl|小新/i;

/** Formats a symmetric compact machine tag (`Mac` / `Win` / `Linux` / truncated hostname) preferring real `platform`. */
export function formatCompactNodeTag(
  nodeId: string,
  nodeName: string,
  nodes: readonly GroupMemberNodeStatus[] = [],
): string | null {
  const normalizedId = normalizeParticipantNode(nodeId);
  const local = isLocalNode(normalizedId);
  const matchedNode = nodes.find((node) => normalizeParticipantNode(node.nodeId) === normalizedId);
  if (matchedNode?.platform) {
    return formatPlatformDisplayName(matchedNode.platform, !local);
  }
  const rawName = nodeName.trim();
  const matchedNodeName = matchedNode?.nodeName?.trim() || '';
  const effectiveName = !rawName || rawName === '本机' || rawName === normalizedId
    ? (matchedNodeName || rawName)
    : rawName;

  const probe = `${effectiveName} ${matchedNodeName} ${normalizedId}`;
  if (MAC_NODE_TAG_REGEX.test(probe)) return 'Mac';
  if (WIN_NODE_TAG_REGEX.test(probe)) return 'Win';
  if (LINUX_NODE_TAG_REGEX.test(probe)) return 'Linux';

  if (effectiveName && effectiveName !== '本机' && !isLocalNode(effectiveName)) {
    return effectiveName.length > 8 ? `${effectiveName.slice(0, 8)}…` : effectiveName;
  }

  return local ? null : normalizedId.slice(0, 8);
}

function resolveNodePlatformBadge(
  nodeId: string,
  nodeName: string,
  nodes: readonly GroupMemberNodeStatus[],
): string {
  const normalizedId = normalizeParticipantNode(nodeId);
  const isRemote = isRemoteNode(normalizedId);
  const matchedNode = nodes.find((node) => normalizeParticipantNode(node.nodeId) === normalizedId);
  if (matchedNode?.platform) {
    return formatPlatformBadge(matchedNode.platform, isRemote);
  }
  const probe = `${nodeName} ${matchedNode?.nodeName ?? ''} ${normalizedId}`;
  if (MAC_NODE_TAG_REGEX.test(probe)) return 'MAC';
  if (WIN_NODE_TAG_REGEX.test(probe)) return 'WIN';
  if (LINUX_NODE_TAG_REGEX.test(probe)) return 'LINUX';
  return formatPlatformBadge(undefined, isRemote);
}

function hasExplicitAuthoritativeBinding(
  authMeta: AuthoritativeAgentMeta | null | undefined,
): boolean {
  if (!authMeta) return false;
  return Boolean(authMeta.sessionId?.trim() || authMeta.provider?.trim());
}

function matchesAuthoritativeBinding(
  item: SessionMemberItem,
  authMeta: AuthoritativeAgentMeta | null | undefined,
): boolean {
  if (!authMeta || !hasExplicitAuthoritativeBinding(authMeta)) return true;
  const authSession = authMeta.sessionId?.trim().toLowerCase() || null;
  const itemSession = item.sessionId?.trim().toLowerCase() || null;
  if (authSession !== null ? itemSession !== authSession : itemSession !== null) {
    return false;
  }
  const authProvider = authMeta.provider?.trim().toLowerCase() || null;
  const itemProvider = item.provider?.trim().toLowerCase() || null;
  if (authProvider !== null && itemProvider !== null && itemProvider !== authProvider) {
    return false;
  }
  return true;
}

function reconcileWithAuthoritativeMeta(
  item: SessionMemberItem,
  authMeta: AuthoritativeAgentMeta | null | undefined,
  nodeOffline: boolean,
): SessionMemberItem {
  if (!authMeta || !hasExplicitAuthoritativeBinding(authMeta) || matchesAuthoritativeBinding(item, authMeta)) {
    return item;
  }
  const authSessionId = authMeta.sessionId?.trim() || null;
  const authProvider = authMeta.provider?.trim() || item.provider;
  const authTaskId = authMeta.primaryProjectId?.trim() || item.taskId;
  const authTaskTitle = authMeta.primaryProjectTitle?.trim() || item.taskTitle;
  const authMemberId = authSessionId
    ? `${item.nodeId}:${authTaskId}:${authSessionId}`
    : `agent:${item.nodeId}:${authMeta.id}`;
  const nextAlive = nodeOffline
    ? false
    : typeof authMeta.alive === 'boolean'
      ? authMeta.alive
      : item.alive;
  const nextBusy = !nodeOffline && nextAlive && Boolean(authMeta.busy);
  const nextStatus: SessionMemberItem['status'] = nextBusy ? 'busy' : nextAlive ? 'idle' : 'offline';
  return {
    ...item,
    sessionId: authSessionId,
    provider: authProvider,
    taskId: authTaskId,
    taskTitle: authTaskTitle,
    memberId: authMemberId,
    isUnassignedTask: !authSessionId,
    alive: nextAlive,
    busy: nextBusy,
    status: nextStatus,
  };
}

function memberPriorityScore(
  item: SessionMemberItem,
  authMeta?: AuthoritativeAgentMeta | null,
): number {
  let score = taskStatusRank(item.status) * 100;
  if (item.isOwner) score += 20;
  if (item.sessionId) score += 10;
  if (item.agentId) score += 5;

  if (authMeta) {
    const authSession = authMeta.sessionId?.trim().toLowerCase() || null;
    const itemSession = item.sessionId?.trim().toLowerCase() || null;
    if (authSession !== null) {
      if (itemSession === authSession) {
        score += 10_000;
      }
    } else if (itemSession === null) {
      // Authoritative agent explicitly has an empty session (e.g. post-engine-switch before first bind):
      // prefer the empty-session row over any stale pre-switch session snapshot.
      score += 10_000;
    }

    const authProvider = authMeta.provider?.trim().toLowerCase() || null;
    const itemProvider = item.provider?.trim().toLowerCase() || null;
    if (authProvider !== null) {
      if (itemProvider === authProvider) {
        score += 5_000;
      } else if (itemProvider === null) {
        score += 1_000;
      }
    }

    const authProjectId = authMeta.primaryProjectId?.trim().toLowerCase() || null;
    if (authProjectId && item.taskId.trim().toLowerCase() === authProjectId) {
      score += 1_000;
    }
  }

  return score;
}

function pickHigherPriorityMember(
  existing: SessionMemberItem,
  candidate: SessionMemberItem,
  authMeta?: AuthoritativeAgentMeta | null,
): SessionMemberItem {
  const existingScore = memberPriorityScore(existing, authMeta);
  const candidateScore = memberPriorityScore(candidate, authMeta);
  const winner = candidateScore > existingScore ? candidate : existing;
  const loser = candidateScore > existingScore ? existing : candidate;

  // Only when both snapshots belong to the exact same authoritative (provider, sessionId) binding
  // may a non-winning snapshot contribute higher live status without replacing identity/target fields.
  const canShareLiveStatus =
    Boolean(authMeta)
    && matchesAuthoritativeBinding(winner, authMeta)
    && matchesAuthoritativeBinding(loser, authMeta)
    && taskStatusRank(loser.status) > taskStatusRank(winner.status);

  return {
    ...winner,
    agentId: winner.agentId || loser.agentId,
    isOwner: winner.isOwner || loser.isOwner,
    ...(canShareLiveStatus
      ? {
          status: loser.status,
          alive: winner.alive || loser.alive,
          busy: winner.busy || loser.busy,
        }
      : {}),
  };
}

/**
 * Builds deduplicated node-grouped member roster for the main work group:
 * - Groups strictly by `nodeId` (`local` first, then remote nodes sorted by display name).
 * - Deduplicates authoritative snapshots by `(nodeId, agentId)` without merging distinct `agentId`s
 *   that share the same `displayName`; legacy agentless rows only fold into matching sessions/owners
 *   or deduplicate among themselves.
 * - Sorts within each node: coordinators (`owner` / `_friday` / `总控`) first -> online/busy -> offline.
 */
function buildGlobalNodeGroups(
  members: GroupMemberRecord[],
  unassignedTasks: GroupUnassignedTaskRecord[],
  nodes: readonly GroupMemberNodeStatus[],
  agentAvatarIndex?: AgentAvatarIndex | null,
  offlineRemoteNodeIds: ReadonlySet<string> = new Set<string>(),
  workbenchNodes: readonly WorkbenchNodeInfo[] = [],
): GlobalNodeMemberGroup[] {
  const nodeNameMap = new Map<string, string>();
  const workbenchNodeNameMap = new Map<string, string>();
  for (const wbNode of workbenchNodes) {
    const nid = normalizeParticipantNode(wbNode.id);
    const label = wbNode.displayName?.trim() || wbNode.name?.trim();
    if (label) {
      workbenchNodeNameMap.set(nid, label);
      nodeNameMap.set(nid, label);
    }
  }
  for (const node of nodes) {
    const nid = normalizeParticipantNode(node.nodeId);
    if (!nodeNameMap.has(nid) && node.nodeName?.trim()) {
      nodeNameMap.set(nid, node.nodeName.trim());
    }
  }

  const rawByNode = new Map<string, SessionMemberItem[]>();
  const pushItem = (nodeId: string, item: SessionMemberItem) => {
    const bucket = rawByNode.get(nodeId);
    if (bucket) bucket.push(item);
    else rawByNode.set(nodeId, [item]);
  };

  for (const rawMember of members) {
    const member = rawMember as MemberRecordWithMeta;
    const taskId = member.taskId?.trim();
    if (!taskId) continue;

    const nodeId = normalizeParticipantNode(member.nodeId);
    const nodeOffline = isRemoteNodeOffline(nodeId, offlineRemoteNodeIds);
    const agentId = member.agentId?.trim() || null;
    if (
      isArchivedAgentTarget(
        {
          nodeId,
          agentId,
          taskId,
          sessionId: member.sessionId,
          memberId: member.memberId,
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
        taskId,
        sessionId: member.sessionId,
      },
      agentAvatarIndex,
    );
    const resolvedAgentId = agentId || authMeta?.id?.trim() || null;
    const isOwner =
      member.role === 'owner'
      || taskId === COORDINATOR_TASK_ID;
    const isAlive = !nodeOffline && Boolean(member.alive);
    const isBusy = isAlive && Boolean(member.busy);
    const status: SessionMemberItem['status'] = isBusy ? 'busy' : isAlive ? 'idle' : 'offline';
    const sessionId = member.sessionId?.trim() || null;
    const authoritativeName = authMeta?.name?.trim() || null;
    const taskTitle = isOwner
      ? (authoritativeName || '星期五')
      : (member.taskTitle?.trim() || taskId);
    const displayName =
      authoritativeName
      || (isOwner
        ? formatOwnerDisplayName(member.sessionLabel)
        : (member.sessionLabel?.trim() || taskTitle));
    const memberNodeName = member.nodeName?.trim();
    if (memberNodeName && !nodeNameMap.has(nodeId)) {
      nodeNameMap.set(nodeId, memberNodeName);
    }
    const resolvedNodeName =
      nodeNameMap.get(nodeId)
      || memberNodeName
      || (isLocalNode(nodeId) ? '本机' : nodeId);
    const itemKey = resolvedAgentId
      ? `${nodeId}:agent:${resolvedAgentId}`
      : sessionId
        ? `${nodeId}:${taskId}:${sessionId}`
        : `${nodeId}:${taskId}:${displayName}`;

    pushItem(nodeId, {
      key: itemKey,
      memberId: member.memberId?.trim() || (sessionId ? `${nodeId}:${taskId}:${sessionId}` : `${nodeId}:${taskId}`),
      agentId: resolvedAgentId,
      nodeId,
      nodeName: resolvedNodeName,
      taskId,
      taskTitle,
      sessionId,
      provider: member.provider ?? null,
      repos: member.repos ?? [],
      displayName,
      isOwner,
      isUnassignedTask: !sessionId,
      status,
      alive: isAlive,
      busy: isBusy,
    });
  }

  // Only fold in coordinator unassigned fallback when a node has no coordinator entry in `members` yet.
  for (const task of unassignedTasks) {
    const taskId = task.taskId?.trim();
    if (!taskId) continue;
    const isOwner = task.role === 'owner' || taskId === COORDINATOR_TASK_ID;
    if (!isOwner) continue;

    const nodeId = normalizeParticipantNode(task.nodeId);
    const existingList = rawByNode.get(nodeId) ?? [];
    if (existingList.some((item) => item.isOwner)) continue;

    const taskNodeName = task.nodeName?.trim();
    if (taskNodeName && !nodeNameMap.has(nodeId)) {
      nodeNameMap.set(nodeId, taskNodeName);
    }
    const resolvedNodeName =
      nodeNameMap.get(nodeId)
      || taskNodeName
      || (isLocalNode(nodeId) ? '本机' : nodeId);

    const ownerAuthMeta = lookupAuthoritativeAgentMeta(
      { nodeId, taskId: COORDINATOR_TASK_ID },
      agentAvatarIndex,
    );
    const ownerDisplayName =
      ownerAuthMeta?.name?.trim()
      || formatOwnerDisplayName(task.taskTitle);

    pushItem(nodeId, {
      key: ownerAuthMeta?.id?.trim() ? `${nodeId}:agent:${ownerAuthMeta.id.trim()}` : `${nodeId}:${taskId}:owner-fallback`,
      memberId: `${nodeId}:${taskId}`,
      agentId: ownerAuthMeta?.id?.trim() || null,
      nodeId,
      nodeName: resolvedNodeName,
      taskId,
      taskTitle: ownerDisplayName,
      sessionId: null,
      provider: null,
      repos: [],
      displayName: ownerDisplayName,
      isOwner: true,
      isUnassignedTask: true,
      status: 'offline',
      alive: false,
      busy: false,
    });
  }

  const groups: GlobalNodeMemberGroup[] = [];

  for (const [nodeId, rawItems] of rawByNode.entries()) {
    // Pass 1: deduplicate authoritative snapshots by exact (case-sensitive) agentId within this node.
    // Distinct agentIds on the same node (including case-differing IDs like `qa-A` vs `qa-a`) MUST NOT be merged.
    // When authoritative agent metadata exists, binding-matched (sessionId + provider) snapshots strictly outrank
    // stale or mismatched-provider snapshots even if the stale snapshot still reports `busy`.
    const byAgentId = new Map<string, SessionMemberItem>();
    const authMetaByAgentKey = new Map<string, AuthoritativeAgentMeta | null>();
    const seenSessionIdsByAgent = new Map<string, Set<string>>();
    let ownerAgentKey: string | null = null;
    const withoutAgentId: SessionMemberItem[] = [];
    for (const item of rawItems) {
      if (item.agentId) {
        const key = item.agentId;
        let agentAuthMeta = authMetaByAgentKey.get(key);
        if (agentAuthMeta === undefined) {
          agentAuthMeta = lookupAuthoritativeAgentMeta({ nodeId, agentId: key }, agentAvatarIndex);
          authMetaByAgentKey.set(key, agentAuthMeta);
        }
        const existing = byAgentId.get(key);
        const merged = existing
          ? pickHigherPriorityMember(existing, item, agentAuthMeta)
          : item;
        byAgentId.set(key, merged);
        if (item.sessionId) {
          const seen = seenSessionIdsByAgent.get(key) ?? new Set<string>();
          seen.add(item.sessionId.toLowerCase());
          seenSessionIdsByAgent.set(key, seen);
        }
        if (merged.isOwner && !ownerAgentKey) {
          ownerAgentKey = key;
        }
      } else {
        withoutAgentId.push(item);
      }
    }

    const nodeIsOffline = isRemoteNodeOffline(nodeId, offlineRemoteNodeIds);
    // Reconcile any agent whose surviving snapshot still mismatches explicit authoritative binding
    // (e.g., when only a stale pre-switch roster row arrived before the refreshed current row).
    for (const [agentKey, merged] of byAgentId.entries()) {
      const reconciled = reconcileWithAuthoritativeMeta(
        merged,
        authMetaByAgentKey.get(agentKey),
        nodeIsOffline,
      );
      if (reconciled !== merged) {
        byAgentId.set(agentKey, reconciled);
      }
    }

    // Index only the winning authoritative sessionId per agent; track eliminated sessionIds separately
    // so stale agentless snapshots for a superseded session can never overwrite or duplicate a live agent.
    const activeSessionIdToAgentKey = new Map<string, string>();
    for (const [agentKey, merged] of byAgentId.entries()) {
      if (merged.sessionId) {
        activeSessionIdToAgentKey.set(merged.sessionId.toLowerCase(), agentKey);
      }
    }
    const supersededSessionIds = new Set<string>();
    for (const seenSessions of seenSessionIdsByAgent.values()) {
      for (const sid of seenSessions) {
        if (!activeSessionIdToAgentKey.has(sid)) {
          supersededSessionIds.add(sid);
        }
      }
    }

    // Pass 2: fold legacy agentless rows without touching distinct agentId entries or overwriting authoritative bindings.
    const legacyByKey = new Map<string, SessionMemberItem>();
    for (const item of withoutAgentId) {
      const normalizedSessionId = item.sessionId?.toLowerCase() ?? null;
      if (normalizedSessionId && supersededSessionIds.has(normalizedSessionId)) {
        continue;
      }
      const matchedAgentKey = normalizedSessionId
        ? activeSessionIdToAgentKey.get(normalizedSessionId)
        : (item.isOwner && ownerAgentKey ? ownerAgentKey : undefined);
      if (matchedAgentKey) {
        const existingAgent = byAgentId.get(matchedAgentKey);
        if (existingAgent) {
          const agentAuthMeta = authMetaByAgentKey.get(matchedAgentKey) ?? null;
          const providerCompatible =
            !existingAgent.provider
            || !item.provider
            || existingAgent.provider.trim().toLowerCase() === item.provider.trim().toLowerCase();
          // Keep the authoritative agent's identity, sessionId, provider, taskId, and memberId intact;
          // only upgrade live status when the legacy row matches the exact active binding.
          if (
            normalizedSessionId
            && existingAgent.sessionId?.toLowerCase() === normalizedSessionId
            && providerCompatible
            && matchesAuthoritativeBinding(item, agentAuthMeta)
            && taskStatusRank(item.status) > taskStatusRank(existingAgent.status)
          ) {
            byAgentId.set(matchedAgentKey, {
              ...existingAgent,
              status: item.status,
              alive: existingAgent.alive || item.alive,
              busy: existingAgent.busy || item.busy,
            });
          }
          continue;
        }
      }
      const legacyKey = normalizedSessionId
        ? `session:${normalizedSessionId}`
        : `task:${item.taskId.toLowerCase()}:${item.displayName.trim().toLowerCase()}`;
      const existingLegacy = legacyByKey.get(legacyKey);
      legacyByKey.set(legacyKey, existingLegacy ? pickHigherPriorityMember(existingLegacy, item) : item);
    }

    const deduped = [...byAgentId.values(), ...legacyByKey.values()].sort((a, b) => {
      if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
      const rankDiff = taskStatusRank(b.status) - taskStatusRank(a.status);
      if (rankDiff !== 0) return rankDiff;
      const nameDiff = a.displayName.localeCompare(b.displayName, 'zh-CN');
      if (nameDiff !== 0) return nameDiff;
      return (a.agentId ?? a.key).localeCompare(b.agentId ?? b.key);
    });

    if (deduped.length === 0) continue;

    const nodeName =
      workbenchNodeNameMap.get(nodeId)
      || nodeNameMap.get(nodeId)
      || deduped[0]?.nodeName
      || (isLocalNode(nodeId) ? '本机' : nodeId);
    const isRemote = isRemoteNode(nodeId);
    const isOffline = isRemoteNodeOffline(nodeId, offlineRemoteNodeIds);
    const onlineCount = isOffline ? 0 : deduped.filter((item) => item.status !== 'offline').length;

    groups.push({
      nodeId,
      nodeName,
      platformBadge: resolveNodePlatformBadge(nodeId, nodeName, nodes),
      isRemote,
      isOffline,
      members: deduped,
      onlineCount,
    });
  }

  return groups.sort((a, b) => {
    const aLocal = isLocalNode(a.nodeId);
    const bLocal = isLocalNode(b.nodeId);
    if (aLocal !== bLocal) return aLocal ? -1 : 1;
    if (a.isOffline !== b.isOffline) return a.isOffline ? 1 : -1;
    return a.nodeName.localeCompare(b.nodeName, 'zh-CN');
  });
}

/** Right column of the 3-column IM workspace with resizable left edge and node-grouped collapsible roster. */
export const GroupChatMembersSidebar = memo(function GroupChatMembersSidebar({
  activeChannel = null,
  channelTitle,
  members,
  unassignedTasks,
  nodes,
  agentAvatarIndex,
  agentParticipants = [],
  isLoading,
  isOwnerOffline = false,
  isActiveDmPinned = false,
  dmPersonalContext = null,
  isDmPersonalDirActive = false,
  onStartDm,
  onOpenTerminal,
  onOpenMessageTerminal,
  onOpenAgentQuickCard,
  onToggleChannelPin,
  onToggleRepoDrawer,
  onFocusTask,
  onCollapse,
  activeTab,
  onActiveTabChange,
  selectedFilesRootPath = null,
  onSelectedFilesRootPathChange,
  onInsertFileReference,
  onOpenTaskFile,
  adHocFilesRoot = null,
  searchInitialQuery = '',
  searchFocusToken = 0,
  searchSenderOptions = [],
  mentionContext,
  onJumpToSearchMessage,
  isPanelActive = true,
  isComposerReadOnly = false,
}: GroupChatMembersSidebarProps) {
  const isProjectGroup = Boolean(activeChannel && isProjectGroupChannel(activeChannel));
  const isArchivedProjectGroup = Boolean(activeChannel && isArchivedProjectChannel(activeChannel));
  const isDmChannel = Boolean(activeChannel && activeChannel.kind === 'dm');
  const projectTarget = useMemo(
    () => (isProjectGroup && activeChannel ? resolveProjectChannelTarget(activeChannel) : null),
    [activeChannel, isProjectGroup],
  );
  const canShowFilesTab = Boolean((isProjectGroup && projectTarget) || adHocFilesRoot);
  const canShowSearchTab = Boolean(activeChannel);
  const defaultPrimaryTab: GroupChatRightSidebarTab = isDmChannel ? 'info' : 'members';
  const [internalActiveTab, setInternalActiveTab] = useState<GroupChatRightSidebarTab>(defaultPrimaryTab);
  const requestedTab = activeTab ?? internalActiveTab;
  const effectiveTab: GroupChatRightSidebarTab =
    requestedTab === 'files'
      ? (canShowFilesTab ? 'files' : defaultPrimaryTab)
      : requestedTab === 'search'
        ? (canShowSearchTab ? 'search' : defaultPrimaryTab)
        : isDmChannel
          ? 'info'
          : 'members';
  const handleSelectTab = useCallback(
    (nextTab: GroupChatRightSidebarTab) => {
      if (!canShowFilesTab && nextTab === 'files') return;
      if (!canShowSearchTab && nextTab === 'search') return;
      if (onActiveTabChange) {
        onActiveTabChange(nextTab);
      } else {
        setInternalActiveTab(nextTab);
      }
    },
    [canShowFilesTab, canShowSearchTab, onActiveTabChange],
  );

  useEffect(() => {
    if (!onCollapse || (effectiveTab !== 'files' && effectiveTab !== 'search') || !isPanelActive) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (typeof document !== 'undefined' && document.querySelector('[role="dialog"], [role="menu"]')) {
        return;
      }
      onCollapse();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [effectiveTab, isPanelActive, onCollapse]);
  const groupChatContext = useGroupChatOptional();
  const tasksCtx = useTasksSafe();
  const publishedAgents = usePublishedAgentsSnapshot();
  const memberContextMenu = useContextMenu<SessionMemberItem>();
  const [pendingConfirmAction, setPendingConfirmAction] = useState<ChatConfirmActionSpec | null>(null);
  const [localQuickCardTarget, setLocalQuickCardTarget] = useState<ChatAgentQuickCardTarget | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState<number>(readPersistedSidebarWidth);
  const [isResizing, setIsResizing] = useState(false);
  const [nodeExpandedMap, setNodeExpandedMap] = useState<Record<string, boolean>>(
    () => readPersistedBooleanMap(CHAT_MEMBERS_NODE_EXPANDED_STORAGE_KEY),
  );
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      resizeCleanupRef.current?.();

      const startX = event.clientX;
      const startWidth = sidebarWidth;
      let latestWidth = startWidth;
      const prevUserSelect = typeof document !== 'undefined' ? document.body.style.userSelect : '';
      if (typeof document !== 'undefined') {
        document.body.style.userSelect = 'none';
      }
      setIsResizing(true);

      const handlePointerMove = (moveEvent: PointerEvent | MouseEvent) => {
        if (!Number.isFinite(moveEvent.clientX)) return;
        // Left-edge handle: dragging LEFT (smaller clientX) widens the right sidebar.
        const delta = startX - moveEvent.clientX;
        latestWidth = clampSidebarWidth(startWidth + delta);
        setSidebarWidth(latestWidth);
      };

      const finishResize = () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('mousemove', handlePointerMove);
        window.removeEventListener('pointerup', finishResize);
        window.removeEventListener('mouseup', finishResize);
        window.removeEventListener('pointercancel', finishResize);
        if (typeof document !== 'undefined') {
          document.body.style.userSelect = prevUserSelect;
        }
        resizeCleanupRef.current = null;
        setIsResizing(false);
        writePersistedSidebarWidth(latestWidth);
      };

      resizeCleanupRef.current = () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('mousemove', handlePointerMove);
        window.removeEventListener('pointerup', finishResize);
        window.removeEventListener('mouseup', finishResize);
        window.removeEventListener('pointercancel', finishResize);
        if (typeof document !== 'undefined') {
          document.body.style.userSelect = prevUserSelect;
        }
      };

      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('mousemove', handlePointerMove);
      window.addEventListener('pointerup', finishResize);
      window.addEventListener('mouseup', finishResize);
      window.addEventListener('pointercancel', finishResize);
    },
    [sidebarWidth],
  );

  const handleResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSidebarWidth((prev) => {
        const next = clampSidebarWidth(prev + KEYBOARD_RESIZE_STEP);
        writePersistedSidebarWidth(next);
        return next;
      });
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSidebarWidth((prev) => {
        const next = clampSidebarWidth(prev - KEYBOARD_RESIZE_STEP);
        writePersistedSidebarWidth(next);
        return next;
      });
    }
  }, []);

  const handleResizeDoubleClick = useCallback(() => {
    setSidebarWidth(DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH);
    writePersistedSidebarWidth(DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH);
  }, []);

  const toggleNodeExpanded = useCallback((nodeId: string) => {
    setNodeExpandedMap((prev) => {
      const currentExpanded = prev[nodeId] !== false;
      const next = {
        ...prev,
        [nodeId]: !currentExpanded,
      };
      writePersistedBooleanMap(CHAT_MEMBERS_NODE_EXPANDED_STORAGE_KEY, next);
      return next;
    });
  }, []);

  const { nodes: workbenchNodes, selfPeerId, activeNodeId } = useNodes();
  const activeOnlineNodeId = useMemo(() => {
    if (!selfPeerId) return '';
    const candidate = normalizePeerId(activeNodeId, selfPeerId);
    const matched = workbenchNodes.find((n) => normalizePeerId(n.id, selfPeerId) === candidate);
    if (!matched) return '';
    return matched.isLocal || matched.status === 'online' ? candidate : '';
  }, [activeNodeId, selfPeerId, workbenchNodes]);
  const needsYouQuotaSnapshot = useNeedsYouQuotaSnapshot(activeOnlineNodeId, {
    fetchIfMissing: false,
  });
  const needsYouAggregation = useMemo(
    () =>
      aggregateNeedsYouItems({
        channels: groupChatContext?.channels,
        messagesByChannel: groupChatContext?.messagesByChannel,
        notifications: groupChatContext?.notifications,
        members: groupChatContext?.members ?? members,
        memberNodes: groupChatContext?.memberNodes ?? nodes,
        workbenchNodes,
        quotaSnapshot: needsYouQuotaSnapshot,
        selfPeerId,
        activeNodeId: activeOnlineNodeId || activeNodeId,
      }),
    [
      activeNodeId,
      activeOnlineNodeId,
      groupChatContext?.channels,
      groupChatContext?.memberNodes,
      groupChatContext?.members,
      groupChatContext?.messagesByChannel,
      groupChatContext?.notifications,
      members,
      needsYouQuotaSnapshot,
      nodes,
      selfPeerId,
      workbenchNodes,
    ],
  );
  const offlineRemoteNodeIds = useMemo(
    () => buildOfflineRemoteNodeIdSet(nodes, workbenchNodes),
    [nodes, workbenchNodes],
  );
  const globalNodeGroups = useMemo(
    () =>
      isProjectGroup
        ? []
        : buildGlobalNodeGroups(
            members,
            unassignedTasks,
            nodes,
            agentAvatarIndex,
            offlineRemoteNodeIds,
            workbenchNodes,
          ),
    [agentAvatarIndex, isProjectGroup, members, nodes, offlineRemoteNodeIds, unassignedTasks, workbenchNodes],
  );
  const projectMembers = useMemo(
    () => (isProjectGroup && activeChannel ? buildProjectParticipantItems(activeChannel, members, agentAvatarIndex) : []),
    [activeChannel, agentAvatarIndex, isProjectGroup, members],
  );
  const avatarIdBySessionKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const member of members) {
      const mMeta = member as MemberRecordWithMeta;
      const avatarId = readAvatarPokemonId(mMeta);
      if (avatarId === null) continue;
      const nid = normalizeParticipantNode(member.nodeId);
      const mAgentId = mMeta.agentId?.trim();
      if (mAgentId) map.set(`${nid}:agent:${mAgentId}`, avatarId);
      const sid = member.sessionId?.trim();
      if (sid) map.set(`${nid}:${member.taskId}:${sid}`, avatarId);
      if (member.memberId?.trim()) map.set(member.memberId.trim(), avatarId);
      if (!mAgentId && !map.has(`${nid}:${member.taskId}`)) map.set(`${nid}:${member.taskId}`, avatarId);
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

  const handleStartSessionDm = useCallback((session: SessionMemberItem) => {
    const dmTarget: StartDmTarget = !session.sessionId && session.agentId
      ? {
          toAgentId: session.agentId,
          toMemberId: `agent:${session.nodeId}:${session.agentId}`,
          toTaskId: session.taskId,
          toNodeId: session.nodeId,
        }
      : {
          ...(session.agentId ? { toAgentId: session.agentId } : {}),
          ...(session.memberId ? { toMemberId: session.memberId } : {}),
          toTaskId: session.taskId,
          toNodeId: session.nodeId,
          ...(session.sessionId ? { toSessionId: session.sessionId } : {}),
        };
    void onStartDm(dmTarget);
  }, [onStartDm]);

  const handleOpenSessionTerminal = useCallback((session: SessionMemberItem) => {
    if (onOpenTerminal) {
      onOpenTerminal(session);
    } else {
      onFocusTask(session.taskId, session.nodeId);
    }
  }, [onFocusTask, onOpenTerminal]);

  const resolveMemberAgentContext = useCallback(
    (session: SessionMemberItem) => {
      const nodeId = normalizeParticipantNode(session.nodeId);
      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId,
          agentId: session.agentId,
          taskId: session.isOwner ? COORDINATOR_TASK_ID : session.taskId,
          sessionId: session.sessionId,
        },
        agentAvatarIndex,
      );
      const matchedAgent = findMatchingAgentRecord(publishedAgents, {
        nodeId,
        agentId: session.agentId || authMeta?.id,
        sessionId: session.sessionId || authMeta?.sessionId,
        taskId: session.taskId,
        isOwner: session.isOwner,
      });
      const resolvedAgentId = session.agentId?.trim() || matchedAgent?.id?.trim() || authMeta?.id?.trim() || null;
      const workspaceDir =
        matchedAgent?.workspaceDir?.trim()
        || authMeta?.workspaceDir?.trim()
        || (session.isOwner && isLocalNode(nodeId) ? tasksCtx?.localFridayTask?.taskDir?.trim() : null)
        || null;
      return {
        nodeId,
        authMeta,
        matchedAgent,
        resolvedAgentId,
        workspaceDir,
      };
    },
    [agentAvatarIndex, publishedAgents, tasksCtx?.localFridayTask?.taskDir],
  );

  const handleViewMemberAgentDetail = useCallback(
    (session: SessionMemberItem) => {
      const resolved = resolveMemberAgentContext(session);
      const targetAgentId = resolved.matchedAgent?.id || resolved.resolvedAgentId;
      if (!targetAgentId) return;
      const quickTarget: ChatAgentQuickCardTarget = {
        agentId: targetAgentId,
        nodeId: resolved.nodeId,
        taskId: session.taskId,
        sessionId:
          session.sessionId
          ?? resolved.matchedAgent?.sessionId
          ?? resolved.authMeta?.sessionId
          ?? null,
        provider:
          session.provider
          ?? resolved.matchedAgent?.provider
          ?? resolved.authMeta?.provider
          ?? null,
        displayName: session.displayName,
        avatarPokemonId: resolveSessionAvatarId(session),
        isOwner: session.isOwner,
        returnComposerFocus: captureComposerFocusSnapshot(activeChannel?.id),
        onOpenTerminal: () => handleOpenSessionTerminal(session),
        onStartDm: () => handleStartSessionDm(session),
      };
      if (onOpenAgentQuickCard) {
        onOpenAgentQuickCard(quickTarget);
      } else {
        setLocalQuickCardTarget(quickTarget);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [handleOpenSessionTerminal, handleStartSessionDm, onOpenAgentQuickCard, resolveMemberAgentContext],
  );

  const handleOpenMemberPrimaryAction = useCallback(
    (session: SessionMemberItem, nodeOffline: boolean) => {
      const resolved = resolveMemberAgentContext(session);
      const targetAgentId = resolved.matchedAgent?.id || resolved.resolvedAgentId;
      if (targetAgentId) {
        handleViewMemberAgentDetail(session);
        return;
      }
      if (!nodeOffline && !isArchivedProjectGroup) {
        handleOpenSessionTerminal(session);
      }
    },
    [handleOpenSessionTerminal, handleViewMemberAgentDetail, isArchivedProjectGroup, resolveMemberAgentContext],
  );

  const handleRemoveMemberFromProject = useCallback(
    (session: SessionMemberItem) => {
      if (!activeChannel || !isProjectGroup || isArchivedProjectGroup) return;
      const projectTarget = resolveProjectChannelTarget(activeChannel);
      const resolved = resolveMemberAgentContext(session);
      if (!projectTarget || !resolved.resolvedAgentId) return;
      const projectNodeId = normalizePeerId(projectTarget.nodeId);
      const agentId = resolved.resolvedAgentId;
      const agentNodeId = resolved.nodeId;
      setPendingConfirmAction({
        kind: 'remove-member',
        title: '移出项目',
        headline: `确认将「${session.displayName}」移出当前项目？`,
        description: '仅解除该员工与当前项目的成员绑定，不会归档或删除员工本身。',
        confirmLabel: '确认移出',
        danger: true,
        onConfirm: async () => {
          if (api.tasks?.removeMember) {
            await api.tasks.removeMember(projectTarget.taskId, agentId, projectNodeId, agentNodeId);
          }
          await Promise.allSettled([
            groupChatContext?.refreshChannels?.() ?? Promise.resolve(),
            groupChatContext?.refreshMembers?.() ?? Promise.resolve(),
            groupChatContext?.refreshAgentAvatars?.() ?? Promise.resolve(),
          ]);
        },
      });
    },
    [activeChannel, groupChatContext, isArchivedProjectGroup, isProjectGroup, resolveMemberAgentContext],
  );

  // Locked v3.4.2 member context menu: strictly 3 actions — 打开终端 / 发起单聊 / 移出项目 (project groups only).
  const memberContextMenuItems = useMemo<ContextMenuItem[]>(() => {
    const session = memberContextMenu.state?.data;
    if (!session) return [];

    const resolved = resolveMemberAgentContext(session);
    const isNodeOffline =
      isRemoteNodeOffline(resolved.nodeId, offlineRemoteNodeIds)
      || Boolean(tasksCtx?.snapshotsByNode?.[resolved.nodeId]?.isOffline)
      || Boolean(tasksCtx?.getNodeSnapshot?.(resolved.nodeId)?.isOffline);

    const items: ContextMenuItem[] = [
      {
        id: 'open-terminal',
        label: '打开终端',
        icon: <Terminal className="h-3.5 w-3.5" />,
        disabled: isNodeOffline || isArchivedProjectGroup,
        onSelect: () => handleOpenSessionTerminal(session),
      },
      {
        id: 'start-dm',
        label: '发起单聊',
        icon: <MessageSquare className="h-3.5 w-3.5" />,
        onSelect: () => handleStartSessionDm(session),
      },
    ];

    if (isProjectGroup && !isArchivedProjectGroup && resolved.resolvedAgentId) {
      items.push({
        id: 'remove-from-project',
        label: '移出项目',
        icon: <UserMinus className="h-3.5 w-3.5" />,
        danger: true,
        disabled: isNodeOffline,
        onSelect: () => handleRemoveMemberFromProject(session),
      });
    }

    return items;
  }, [
    handleOpenSessionTerminal,
    handleRemoveMemberFromProject,
    handleStartSessionDm,
    isArchivedProjectGroup,
    isProjectGroup,
    memberContextMenu.state?.data,
    offlineRemoteNodeIds,
    resolveMemberAgentContext,
    tasksCtx,
  ]);

  const resolveMemberDisplayMeta = (session: SessionMemberItem) => {
    const nid = normalizeParticipantNode(session.nodeId);
    const authMeta = lookupAuthoritativeAgentMeta(
      {
        nodeId: nid,
        agentId: session.agentId,
        taskId: session.isOwner ? COORDINATOR_TASK_ID : session.taskId,
        sessionId: session.sessionId,
      },
      agentAvatarIndex,
    );
    const rawLevel = authMeta?.level ?? null;
    const level = typeof rawLevel === 'number' && Number.isInteger(rawLevel) && rawLevel >= 1 && rawLevel <= 100
      ? rawLevel
      : null;
    const isMaxLevel = level === 100 || Boolean(authMeta?.isMaxLevel);
    const roleLabel = authMeta?.isCoordinator || session.isOwner ? '总控' : null;
    return { level, isMaxLevel, roleLabel };
  };

  const renderSessionRow = (session: SessionMemberItem, nodeOffline = false) => {
    const isOffline = nodeOffline || session.status === 'offline';
    const effectiveStatus = nodeOffline ? 'offline' : session.status;
    const statusLabel = nodeOffline
      ? '离线'
      : effectiveStatus === 'busy' || effectiveStatus === 'idle'
        ? null
        : getTaskStatusLabel(session.status);
    const providerTag = session.provider ? session.provider.toUpperCase() : null;
    const sessionAvatarId = resolveSessionAvatarId(session);
    const resolvedPokemon = getPokemonAvatarForTask(
      session.taskId,
      session.nodeId,
      session.displayName,
      session.sessionId,
      sessionAvatarId,
    );
    const easterEggTitle = getPokemonEasterEggTitle(resolvedPokemon.id);
    const { level, isMaxLevel, roleLabel } = resolveMemberDisplayMeta(session);
    const subtitleParts = [roleLabel, statusLabel].filter(Boolean);
    const rowTitle = [
      session.displayName,
      easterEggTitle,
      level !== null ? `Lv.${level}` : null,
      statusLabel,
      providerTag,
      session.nodeName,
    ]
      .filter(Boolean)
      .join(' · ');

    const resolvedForClick = resolveMemberAgentContext(session);
    const hasAgentProfile = Boolean(resolvedForClick.matchedAgent?.id || resolvedForClick.resolvedAgentId);
    const isRowButtonDisabled = !hasAgentProfile && nodeOffline;
    const memberNeedsYouItems = getNeedsYouItemsForAgent(needsYouAggregation, {
      nodeId: session.nodeId,
      agentId: resolvedForClick.matchedAgent?.id || resolvedForClick.resolvedAgentId || session.agentId,
      sessionId: session.sessionId,
      taskId: session.taskId,
      provider: session.provider ?? resolvedForClick.matchedAgent?.provider ?? resolvedForClick.authMeta?.provider,
      isOffline,
      isBusy: effectiveStatus === 'busy',
      selfPeerId,
    });

    return (
      <div
        key={session.key}
        data-testid={`chat-member-row-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
        data-member-id={session.memberId ?? ''}
        data-member-status={effectiveStatus}
        data-node-offline={nodeOffline ? 'true' : 'false'}
        title={rowTitle}
        onContextMenu={(event) => memberContextMenu.open(event, session)}
        className={`group relative flex items-center gap-1 px-2 py-1.5 transition-colors [clip-path:var(--gba-cut-sm)] ${
          nodeOffline ? 'opacity-75' : ''
        } hover:bg-[var(--surface-hover)]`}
      >
        <button
          type="button"
          disabled={isRowButtonDisabled}
          aria-label={
            hasAgentProfile
              ? `查看 ${session.displayName} 员工档案`
              : nodeOffline
                ? `${session.displayName}（节点离线，暂不可打开终端）`
                : `打开 ${session.displayName} 终端`
          }
          title={
            hasAgentProfile
              ? `${rowTitle} · 查看员工档案`
              : nodeOffline
                ? `${rowTitle} · 节点离线`
                : `${rowTitle} · 打开终端`
          }
          onMouseDown={hasAgentProfile ? (event) => event.preventDefault() : undefined}
          onClick={() => handleOpenMemberPrimaryAction(session, nodeOffline)}
          className={`flex min-w-0 flex-1 items-center gap-2.5 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 ${
            isRowButtonDisabled ? 'cursor-not-allowed' : 'cursor-pointer'
          }`}
        >
          <span aria-hidden="true" className={nodeOffline ? 'shrink-0 saturate-50' : 'shrink-0'}>
            <PokemonAvatar
              taskId={session.taskId}
              nodeId={session.nodeId}
              sessionId={session.sessionId}
              avatarPokemonId={sessionAvatarId}
              label={session.displayName}
              size="lg"
              boxClassName="h-9 w-9"
              status={effectiveStatus}
              dimOffline={false}
            />
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={`min-w-0 truncate text-[13px] leading-tight ${
                  isOffline
                    ? 'font-normal text-muted-foreground'
                    : 'font-medium text-foreground'
                }`}
              >
                {session.displayName}
              </span>
              {easterEggTitle && (
                <span
                  data-testid={`member-easter-egg-badge-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
                  className="shrink-0 text-[10px] font-medium leading-none text-[var(--gba-gold-text,#975800)]"
                >
                  {easterEggTitle}
                </span>
              )}
            </div>
            {subtitleParts.length > 0 && (
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
                <span
                  className={`min-w-0 truncate text-[11px] leading-tight ${
                    effectiveStatus === 'busy'
                      ? 'text-[var(--gba-green,#007A52)] dark:text-emerald-400'
                      : 'text-muted-foreground'
                  }`}
                >
                  {subtitleParts.join(' · ')}
                </span>
              </div>
            )}
          </div>
          {level !== null && (
            <span
              data-testid={`member-level-badge-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
              data-max-level={isMaxLevel ? 'true' : 'false'}
              className={`inline-flex shrink-0 items-center text-[11px] tabular-nums leading-none ${
                isMaxLevel
                  ? 'font-semibold text-[var(--gba-gold-text,#975800)]'
                  : 'font-normal text-muted-foreground'
              }`}
            >
              Lv.{level}
            </span>
          )}
        </button>

        {memberNeedsYouItems.length > 0 && (
          <AgentNeedsYouBadge
            compact
            items={memberNeedsYouItems}
            agentName={session.displayName}
            testId={`member-needs-you-badge-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
          />
        )}

        <div className="flex shrink-0 items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          <button
            type="button"
            aria-label={`与 ${session.displayName} 单聊`}
            title="发起单聊"
            onClick={(event) => {
              event.stopPropagation();
              handleStartSessionDm(session);
            }}
            className="flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-active)] hover:text-foreground"
          >
            <PixelChatIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    );
  };

  const renderNodeGroup = (group: GlobalNodeMemberGroup) => {
    const isExpanded = nodeExpandedMap[group.nodeId] !== false;
    return (
      <section
        key={group.nodeId}
        data-testid={`chat-members-node-group-${group.nodeId}`}
        data-node-offline={group.isOffline ? 'true' : 'false'}
        className="space-y-0.5"
      >
        <button
          type="button"
          data-testid={`chat-members-node-toggle-${group.nodeId}`}
          aria-expanded={isExpanded}
          onClick={() => toggleNodeExpanded(group.nodeId)}
          className="flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {isExpanded ? (
              <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/75" />
            ) : (
              <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/75" />
            )}
            <span
              className={`truncate text-[11px] font-medium ${
                group.isOffline ? 'text-muted-foreground/70' : 'text-muted-foreground'
              }`}
            >
              {group.nodeName}
            </span>
            <span
              data-testid={`chat-members-node-platform-${group.nodeId}`}
              className="shrink-0 text-[10px] font-normal uppercase tracking-wide text-muted-foreground/55"
            >
              {group.platformBadge}
            </span>
            {group.isOffline && (
              <span
                data-testid={`chat-members-node-offline-${group.nodeId}`}
                className="shrink-0 rounded-md bg-black/[0.05] px-1.5 py-0.5 text-[9px] font-medium leading-none text-muted-foreground dark:bg-white/[0.07]"
              >
                离线
              </span>
            )}
          </div>
          <span
            data-testid={`chat-members-node-count-${group.nodeId}`}
            title={`在线 ${group.onlineCount} / 共 ${group.members.length} 人`}
            className="shrink-0 text-[11px] tabular-nums text-muted-foreground/60"
          >
            {group.onlineCount > 0 ? `${group.onlineCount}/${group.members.length}` : group.members.length}
          </span>
        </button>

        {isExpanded && (
          <div className="space-y-0.5">
            {group.members.map((member) => renderSessionRow(member, group.isOffline))}
          </div>
        )}
      </section>
    );
  };

  const renderProjectMemberRow = (session: SessionMemberItem) => {
    const isNodeOffline =
      isRemoteNodeOffline(session.nodeId, offlineRemoteNodeIds)
      || Boolean(tasksCtx?.snapshotsByNode?.[session.nodeId]?.isOffline)
      || Boolean(tasksCtx?.getNodeSnapshot?.(session.nodeId)?.isOffline);
    const isOffline = session.status === 'offline' || isNodeOffline;
    const isPm = session.memberRole?.toLowerCase() === 'pm';
    const effectiveStatus = isNodeOffline ? 'offline' : session.status;
    const statusLabel = isNodeOffline
      ? '离线'
      : effectiveStatus === 'busy' || effectiveStatus === 'idle'
        ? null
        : getTaskStatusLabel(session.status);
    const nodeTag = formatCompactNodeTag(session.nodeId, session.nodeName, nodes);
    const providerTag = session.provider ? session.provider.toUpperCase() : null;
    const sessionAvatarId = resolveSessionAvatarId(session);
    const resolvedPokemon = getPokemonAvatarForTask(
      session.taskId,
      session.nodeId,
      session.displayName,
      session.sessionId,
      sessionAvatarId,
    );
    const easterEggTitle = getPokemonEasterEggTitle(resolvedPokemon.id);
    const { level, isMaxLevel, roleLabel } = resolveMemberDisplayMeta(session);
    const subtitleParts = [
      nodeTag && roleLabel ? `${nodeTag} ${roleLabel}` : (roleLabel || nodeTag),
      isArchivedProjectGroup ? null : statusLabel,
    ].filter(Boolean);
    const rowTitle = [
      session.displayName,
      easterEggTitle,
      level !== null ? `Lv.${level}` : null,
      isPm ? 'PM' : null,
      statusLabel,
      providerTag,
      session.nodeName,
    ]
      .filter(Boolean)
      .join(' · ');

    const rowBody = (
      <>
        <span
          aria-hidden="true"
          className={isNodeOffline || isArchivedProjectGroup ? 'shrink-0 opacity-75 saturate-50' : 'shrink-0'}
        >
          <PokemonAvatar
            taskId={session.taskId}
            nodeId={session.nodeId}
            sessionId={session.sessionId}
            avatarPokemonId={sessionAvatarId}
            label={session.displayName}
            size="lg"
            boxClassName="h-9 w-9"
            status={isArchivedProjectGroup ? null : isNodeOffline ? 'offline' : session.status}
            dimOffline={isNodeOffline || isArchivedProjectGroup}
          />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={`min-w-0 truncate text-[13px] leading-tight ${
                isArchivedProjectGroup || isOffline
                  ? 'font-normal text-muted-foreground'
                  : 'font-medium text-foreground'
              }`}
            >
              {session.displayName}
            </span>
            {easterEggTitle && (
              <span
                data-testid={`member-easter-egg-badge-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
                className="shrink-0 text-[10px] font-medium leading-none text-[var(--gba-gold-text,#975800)]"
              >
                {easterEggTitle}
              </span>
            )}
          </div>
          {(isPm || subtitleParts.length > 0) && (
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
              {isPm && (
                <span
                  data-testid={`project-member-pm-badge-${session.agentId || session.taskId}`}
                  className="shrink-0 border border-[#E6CFA0] bg-[#FFF4D8] px-1.5 py-0.5 text-[10px] font-semibold uppercase leading-none text-[var(--gba-gold-text,#975800)] [clip-path:var(--gba-cut-sm)] dark:border-transparent dark:bg-[#FFD16A]/15"
                >
                  PM
                </span>
              )}
              {subtitleParts.length > 0 && (
                <span
                  className={`min-w-0 truncate text-[11px] leading-tight ${
                    effectiveStatus === 'busy' && !isArchivedProjectGroup
                      ? 'text-[var(--gba-green,#007A52)] dark:text-emerald-400'
                      : 'text-muted-foreground'
                  }`}
                >
                  {subtitleParts.join(' · ')}
                </span>
              )}
            </div>
          )}
        </div>
        {level !== null && (
          <span
            data-testid={`member-level-badge-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
            data-max-level={isMaxLevel ? 'true' : 'false'}
            className={`inline-flex shrink-0 items-center text-[11px] tabular-nums leading-none ${
              isMaxLevel
                ? 'font-semibold text-[var(--gba-gold-text,#975800)]'
                : 'font-normal text-muted-foreground'
            }`}
          >
            Lv.{level}
          </span>
        )}
      </>
    );

    const resolvedForProjectClick = resolveMemberAgentContext(session);
    const hasProjectMemberProfile = Boolean(
      resolvedForProjectClick.matchedAgent?.id || resolvedForProjectClick.resolvedAgentId,
    );
    const isProjectRowDisabled = !hasProjectMemberProfile && (isArchivedProjectGroup || isNodeOffline);
    const projectMemberNeedsYouItems = isArchivedProjectGroup
      ? []
      : getNeedsYouItemsForAgent(needsYouAggregation, {
          nodeId: session.nodeId,
          agentId:
            resolvedForProjectClick.matchedAgent?.id
            || resolvedForProjectClick.resolvedAgentId
            || session.agentId,
          sessionId: session.sessionId,
          taskId: session.taskId,
          provider:
            session.provider
            ?? resolvedForProjectClick.matchedAgent?.provider
            ?? resolvedForProjectClick.authMeta?.provider,
          isOffline,
          isBusy: effectiveStatus === 'busy',
          selfPeerId,
        });

    return (
      <div
        key={session.key}
        data-testid={`chat-member-row-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
        data-member-id={session.memberId ?? ''}
        data-member-status={isNodeOffline ? 'offline' : session.status}
        data-node-offline={isNodeOffline ? 'true' : 'false'}
        title={rowTitle}
        onContextMenu={(event) => memberContextMenu.open(event, session)}
        className="group relative flex items-center gap-1 px-2 py-1.5 transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)]"
      >
        {isProjectRowDisabled ? (
          <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
            {rowBody}
          </div>
        ) : (
          <button
            type="button"
            aria-label={
              hasProjectMemberProfile
                ? `查看 ${session.displayName} 员工档案`
                : `打开 ${session.displayName} 终端`
            }
            title={
              hasProjectMemberProfile
                ? `${rowTitle} · 查看员工档案`
                : `${rowTitle} · 打开终端`
            }
            onMouseDown={hasProjectMemberProfile ? (event) => event.preventDefault() : undefined}
            onClick={() => handleOpenMemberPrimaryAction(session, isNodeOffline)}
            className={`flex min-w-0 flex-1 items-center gap-2.5 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 cursor-pointer ${
              isNodeOffline && !hasProjectMemberProfile ? 'opacity-60' : ''
            }`}
          >
            {rowBody}
          </button>
        )}

        {projectMemberNeedsYouItems.length > 0 && (
          <AgentNeedsYouBadge
            compact
            items={projectMemberNeedsYouItems}
            agentName={session.displayName}
            testId={`member-needs-you-badge-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
          />
        )}

        {!isArchivedProjectGroup && (
          <div className="flex shrink-0 items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
            <button
              type="button"
              aria-label={`与 ${session.displayName} 单聊`}
              title="发起单聊"
              onClick={(event) => {
                event.stopPropagation();
                handleStartSessionDm(session);
              }}
              className="flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-active)] hover:text-foreground"
            >
              <PixelChatIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    );
  };

  const isProjectNodeOffline = Boolean(
    projectTarget
    && (
      isRemoteNodeOffline(projectTarget.nodeId, offlineRemoteNodeIds)
      || Boolean(tasksCtx?.snapshotsByNode?.[normalizeParticipantNode(projectTarget.nodeId)]?.isOffline)
      || Boolean(tasksCtx?.getNodeSnapshot?.(normalizeParticipantNode(projectTarget.nodeId))?.isOffline)
    ),
  );
  const totalGlobalMembersCount = useMemo(
    () => globalNodeGroups.reduce((sum, group) => sum + group.members.length, 0),
    [globalNodeGroups],
  );

  return (
    <aside
      data-testid="group-chat-members-sidebar"
      data-members-scope={isProjectGroup ? 'project' : 'global'}
      data-members-readonly={isArchivedProjectGroup ? 'true' : 'false'}
      data-active-tab={effectiveTab}
      aria-label={
        effectiveTab === 'files'
          ? '项目文件面板'
          : isArchivedProjectGroup
            ? '历史参与成员面板（只读）'
            : isProjectGroup
              ? '项目群成员面板'
              : '在线成员面板'
      }
      style={{ width: sidebarWidth }}
      className="relative flex h-full shrink-0 flex-col border-l border-[var(--surface-hairline)] bg-[var(--surface-sidebar)]"
    >
      {/* Left-edge drag resize handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整成员边栏宽度"
        aria-valuemin={MIN_CHAT_MEMBERS_SIDEBAR_WIDTH}
        aria-valuemax={MAX_CHAT_MEMBERS_SIDEBAR_WIDTH}
        aria-valuenow={sidebarWidth}
        tabIndex={0}
        data-testid="group-chat-members-resize-handle"
        title="拖拽调整宽度（双击重置默认宽度）"
        onPointerDown={handleResizePointerDown}
        onKeyDown={handleResizeKeyDown}
        onDoubleClick={handleResizeDoubleClick}
        className="group/resize absolute bottom-0 -left-[3px] top-0 z-20 w-[6px] cursor-col-resize select-none focus:outline-none"
      >
        <div
          className={`mx-auto h-full w-[2px] transition-colors ${
            isResizing
              ? 'bg-primary/80'
              : 'bg-transparent group-hover/resize:bg-primary/50 group-focus-visible/resize:bg-primary/70'
          }`}
        />
      </div>

      <header className="flex h-[52px] shrink-0 items-center justify-between gap-1.5 border-b border-[var(--surface-hairline)] px-3">
        <div
          role="tablist"
          aria-label={isDmChannel ? '单聊右侧面板' : '群聊右侧面板'}
          className="flex h-full min-w-0 items-center gap-1"
        >
          {isDmChannel ? (
            <button
              type="button"
              role="tab"
              data-testid="group-chat-right-tab-info"
              aria-selected={effectiveTab === 'info'}
              onClick={() => handleSelectTab('info')}
              className={`relative inline-flex h-full shrink-0 items-center px-2 text-[13px] transition-colors focus:outline-none ${
                effectiveTab === 'info'
                  ? 'font-medium text-foreground after:absolute after:bottom-0 after:left-1.5 after:right-1.5 after:h-[2px] after:rounded-full after:bg-primary'
                  : 'font-normal text-muted-foreground hover:text-foreground'
              }`}
            >
              详情
            </button>
          ) : (
            <button
              type="button"
              role="tab"
              data-testid="group-chat-right-tab-members"
              aria-selected={effectiveTab === 'members'}
              onClick={() => handleSelectTab('members')}
              className={`relative inline-flex h-full min-w-0 items-center gap-1 px-2 text-[13px] transition-colors focus:outline-none ${
                effectiveTab === 'members'
                  ? 'font-medium text-foreground after:absolute after:bottom-0 after:left-1.5 after:right-1.5 after:h-[2px] after:rounded-full after:bg-primary'
                  : 'font-normal text-muted-foreground hover:text-foreground'
              }`}
            >
              <span
                data-testid={isProjectGroup ? 'project-group-members-heading' : undefined}
                className="truncate"
              >
                {isProjectGroup
                  ? (isArchivedProjectGroup ? `历史成员 ${projectMembers.length}` : `成员 ${projectMembers.length}`)
                  : (totalGlobalMembersCount > 0 ? `成员 ${totalGlobalMembersCount}` : '成员')}
              </span>
            </button>
          )}

          {canShowFilesTab && (
            <button
              type="button"
              role="tab"
              data-testid="group-chat-right-tab-files"
              aria-selected={effectiveTab === 'files'}
              onClick={() => handleSelectTab('files')}
              className={`relative inline-flex h-full shrink-0 items-center px-2 text-[13px] transition-colors focus:outline-none ${
                effectiveTab === 'files'
                  ? 'font-medium text-foreground after:absolute after:bottom-0 after:left-1.5 after:right-1.5 after:h-[2px] after:rounded-full after:bg-primary'
                  : 'font-normal text-muted-foreground hover:text-foreground'
              }`}
            >
              文件
            </button>
          )}

          {canShowSearchTab && (
            <button
              type="button"
              role="tab"
              data-testid="group-chat-right-tab-search"
              aria-selected={effectiveTab === 'search'}
              onClick={() => handleSelectTab('search')}
              className={`relative inline-flex h-full shrink-0 items-center px-2 text-[13px] transition-colors focus:outline-none ${
                effectiveTab === 'search'
                  ? 'font-medium text-foreground after:absolute after:bottom-0 after:left-1.5 after:right-1.5 after:h-[2px] after:rounded-full after:bg-primary'
                  : 'font-normal text-muted-foreground hover:text-foreground'
              }`}
            >
              搜索
            </button>
          )}
        </div>
      </header>

      {effectiveTab === 'search' && activeChannel ? (
        <GroupChatSearchPanel
          embedded
          open
          channelId={activeChannel.id}
          channelTitle={channelTitle || activeChannel.title}
          initialQuery={searchInitialQuery}
          focusToken={searchFocusToken}
          senderOptions={searchSenderOptions}
          mentionContext={mentionContext}
          onJumpToMessage={onJumpToSearchMessage ?? (() => undefined)}
          onClose={() => onCollapse?.()}
        />
      ) : canShowFilesTab && effectiveTab === 'files' && (projectTarget || adHocFilesRoot) ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <GroupChatProjectFilesPanel
            projectTaskId={projectTarget?.taskId ?? ''}
            projectNodeId={adHocFilesRoot?.nodeId ?? projectTarget?.nodeId ?? selfPeerId}
            selectedRootPath={adHocFilesRoot ? adHocFilesRoot.path : selectedFilesRootPath}
            onSelectedRootPathChange={onSelectedFilesRootPathChange}
            isReadOnly={isComposerReadOnly || isArchivedProjectGroup}
            isNodeOffline={
              adHocFilesRoot
                ? isRemoteNodeOffline(adHocFilesRoot.nodeId, offlineRemoteNodeIds)
                : isProjectNodeOffline
            }
            onInsertFileReference={onInsertFileReference}
            onOpenTaskFile={onOpenTaskFile}
            adHocRoot={adHocFilesRoot}
          />
        </div>
      ) : isDmChannel && activeChannel ? (
        <div
          data-testid="chat-dm-info-panel"
          className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2.5 py-3"
        >
          {(() => {
            const terminalParticipants = agentParticipants.filter((participant) =>
              Boolean(participant.taskId || extractParticipantAgentId(participant)),
            );
            const isParticipantNodeOffline = (rawNodeId?: string | null): boolean => {
              const normalized = normalizePeerId(rawNodeId);
              if (isLocalNode(normalized)) return false;
              if (isRemoteNodeOffline(normalized, offlineRemoteNodeIds)) return true;
              if (!isOwnerOffline) return false;
              const explicitlyReachable = nodes.some(
                (entry) => normalizePeerId(entry.nodeId) === normalized && entry.reachable !== false,
              );
              return !explicitlyReachable;
            };
            const resolvedTitle = channelTitle || activeChannel.title;
            return (
              <>
                <div className="flex flex-col gap-0.5">
                  {terminalParticipants.length === 1 && onOpenMessageTerminal && (() => {
                    const sole = terminalParticipants[0];
                    const soleAgentId = extractParticipantAgentId(sole);
                    const soleTaskId = sole.taskId?.trim() || soleAgentId || '';
                    if (!soleTaskId) return null;
                    return (
                      <button
                        type="button"
                        data-testid="chat-header-open-terminal"
                        disabled={isOwnerOffline}
                        title={isOwnerOffline ? '所属节点当前离线，暂不可打开终端' : `打开 ${resolvedTitle} 终端 CLI`}
                        aria-label={`打开 ${resolvedTitle} 终端 CLI`}
                        onClick={() => {
                          if (isOwnerOffline) return;
                          onOpenMessageTerminal({
                            taskId: soleTaskId,
                            nodeId: sole.nodeId || getCurrentSelfPeerId(),
                            agentId: soleAgentId,
                            sessionId: sole.sessionId ?? null,
                            label: sole.sessionLabel || sole.label || resolvedTitle,
                          });
                        }}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs text-foreground/90 transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <PixelTerminalIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">打开终端</span>
                      </button>
                    );
                  })()}

                  {terminalParticipants.length >= 2 && onOpenMessageTerminal && (
                    <>
                      {terminalParticipants.map((participant) => {
                        const participantAgentId = extractParticipantAgentId(participant);
                        const participantTaskId = participant.taskId?.trim() || participantAgentId!;
                        const isOwnerParticipant = participant.kind === 'owner' || participantTaskId === COORDINATOR_TASK_ID;
                        const shortLabel = isOwnerParticipant
                          ? formatOwnerDisplayName(participant.sessionLabel)
                          : participant.sessionLabel?.trim() || participant.taskTitle?.trim() || participant.label || participantTaskId;
                        const participantNodeId = participant.nodeId || getCurrentSelfPeerId();
                        const participantOffline = isParticipantNodeOffline(participantNodeId);
                        return (
                          <button
                            key={participant.key}
                            type="button"
                            disabled={participantOffline}
                            data-testid={`chat-header-open-terminal-${participantTaskId}-${participant.sessionId || 'task'}`}
                            title={
                              participantOffline
                                ? `${shortLabel} 所属节点当前离线，暂不可打开终端`
                                : `打开 ${shortLabel} 终端 CLI`
                            }
                            aria-label={`打开 ${shortLabel} 终端 CLI`}
                            onClick={() => {
                              if (participantOffline) return;
                              onOpenMessageTerminal({
                                taskId: participantTaskId,
                                nodeId: participantNodeId,
                                agentId: participantAgentId,
                                sessionId: participant.sessionId ?? null,
                                label: shortLabel,
                              });
                            }}
                            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs text-foreground/90 transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            <PixelTerminalIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            <span className="truncate">终端 · {shortLabel}</span>
                          </button>
                        );
                      })}
                    </>
                  )}

                  {onToggleChannelPin && (
                    <button
                      type="button"
                      data-testid="chat-header-pin-button"
                      aria-pressed={isActiveDmPinned}
                      aria-label={isActiveDmPinned ? '取消置顶单聊' : '置顶单聊'}
                      onClick={() => onToggleChannelPin(activeChannel.id)}
                      className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs text-foreground/90 transition-colors hover:bg-[var(--surface-hover)]"
                    >
                      {isActiveDmPinned ? (
                        <PixelPinOffIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <PixelPinIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate">{isActiveDmPinned ? '取消置顶单聊' : '置顶单聊'}</span>
                    </button>
                  )}
                </div>

                {dmPersonalContext && (
                  <div
                    data-testid="agent-context-quick-actions"
                    className="flex flex-col gap-0.5 border-t border-[var(--surface-hairline)] pt-2"
                  >
                    {onToggleRepoDrawer && (
                      <button
                        type="button"
                        disabled={isOwnerOffline}
                        onClick={() => {
                          if (isOwnerOffline) return;
                          onToggleRepoDrawer({
                            name: dmPersonalContext.label,
                            path: dmPersonalContext.workspaceDir,
                            ...(dmPersonalContext.isRemote ? { nodeId: dmPersonalContext.nodeId } : {}),
                          });
                        }}
                        title={isOwnerOffline ? '所属节点当前离线，暂不可访问目录' : `打开个人目录：${dmPersonalContext.workspaceDir}`}
                        className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                          isDmPersonalDirActive
                            ? 'bg-primary/15 font-medium text-primary dark:bg-[color-mix(in_srgb,var(--gba-brand)_20%,transparent)] dark:text-[var(--gba-blue)]'
                            : 'text-foreground/90 hover:bg-[var(--surface-hover)]'
                        }`}
                      >
                        <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">个人目录</span>
                      </button>
                    )}
                    {onOpenTaskFile && (
                      <>
                        <button
                          type="button"
                          disabled={isOwnerOffline}
                          onClick={() => {
                            if (isOwnerOffline) return;
                            const agentsPath = `${dmPersonalContext.cleanWorkspaceDir}/AGENTS.md`;
                            onOpenTaskFile(agentsPath, dmPersonalContext.nodeId || getCurrentSelfPeerId());
                          }}
                          title={isOwnerOffline ? '所属节点当前离线，暂不可读取远端文档' : `${dmPersonalContext.cleanWorkspaceDir}/AGENTS.md`}
                          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs text-foreground/90 transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">AGENTS.md</span>
                        </button>
                        <button
                          type="button"
                          disabled={isOwnerOffline}
                          onClick={() => {
                            if (isOwnerOffline) return;
                            const memoryPath = `${dmPersonalContext.cleanWorkspaceDir}/memory.md`;
                            onOpenTaskFile(memoryPath, dmPersonalContext.nodeId || getCurrentSelfPeerId());
                          }}
                          title={isOwnerOffline ? '所属节点当前离线，暂不可读取远端文档' : `${dmPersonalContext.cleanWorkspaceDir}/memory.md`}
                          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs text-foreground/90 transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">memory</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </>
            );
          })()}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-3 pt-2.5">
            {isProjectGroup ? (
              projectMembers.length > 0 ? (
                <div data-testid="project-members-list" className="space-y-0.5">
                  {projectMembers.map(renderProjectMemberRow)}
                </div>
              ) : (
                <div className="px-2 py-6 text-center text-[12px] text-muted-foreground">
                  {isLoading ? '正在加载项目群成员…' : isArchivedProjectGroup ? '暂无历史参与记录' : '该项目群暂无成员'}
                </div>
              )
            ) : globalNodeGroups.length === 1 ? (
              <div data-testid="members-flat-list" className="space-y-0.5">
                {globalNodeGroups[0].members.map((member) =>
                  renderSessionRow(member, globalNodeGroups[0].isOffline),
                )}
              </div>
            ) : globalNodeGroups.length > 1 ? (
              <div data-testid="members-flat-list" className="space-y-2.5">
                {globalNodeGroups.map(renderNodeGroup)}
              </div>
            ) : (
              <div className="px-2 py-6 text-center text-[12px] text-muted-foreground">
                {isLoading ? '正在查询实时成员…' : '暂无活跃成员'}
              </div>
            )}
          </div>
        </div>
      )}

      <AppContextMenu
        anchor={memberContextMenu.state?.anchor ?? null}
        items={memberContextMenuItems}
        onClose={memberContextMenu.close}
        ariaLabel="成员操作菜单"
        testId="chat-member-context-menu"
      />

      <ChatConfirmActionModal
        action={pendingConfirmAction}
        onClose={() => setPendingConfirmAction(null)}
      />

      {!onOpenAgentQuickCard && localQuickCardTarget && (
        <ChatAgentQuickCard
          target={localQuickCardTarget}
          activeChannelId={activeChannel?.id ?? ''}
          isCurrentDirectDmTarget={Boolean(isDmChannel)}
          members={members}
          nodes={nodes}
          agentAvatarIndex={agentAvatarIndex}
          onClose={() => setLocalQuickCardTarget(null)}
        />
      )}
    </aside>
  );
});

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  Archive,
  AtSign,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Terminal,
  UserMinus,
  UserRound,
} from 'lucide-react';

import type { AgentRecord } from '@/modules/agents';
import {
  isArchivedAgentTarget,
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  formatOwnerDisplayName,
  isArchivedProjectChannel,
  isProjectGroupChannel,
  resolveProjectChannelTarget,
} from '@/modules/group-chat/channelDisplay';
import { ChatAgentEditModalHost } from '@/modules/group-chat/ChatContextActionModals';
import {
  findMatchingAgentRecord,
  isCoordinatorMemberLike,
  usePublishedAgentsSnapshot,
  useTasksSafe,
} from '@/modules/group-chat/chatContextMenuHelpers';
import {
  useGroupChatOptional,
  type StartDmTarget,
} from '@/modules/group-chat/context/GroupChatContext';
import { PokemonAvatar, readAvatarPokemonId } from '@/modules/group-chat/GroupChatAvatar';
import {
  GroupChatProjectFilesPanel,
  type ProjectFilesRootItem,
} from '@/modules/group-chat/GroupChatProjectFilesPanel';
import {
  getPokemonAvatarById,
  getPokemonAvatarForTask,
  getPokemonEasterEggTitle,
} from '@/modules/group-chat/pokemonAvatars';
import {
  buildOfflineRemoteNodeIdSet,
  isRemoteNodeOffline,
} from '@/modules/group-chat/structuredMentions';
import {
  getTaskStatusLabel,
  taskStatusRank,
  type SessionMemberItem,
} from '@/modules/group-chat/taskMemberAggregation';
import { useNodes } from '@/modules/nodes';
import { api, readApiJson } from '@/shared/api';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  formatPlatformDisplayName,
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
  PixelChevronsRightIcon,
  useContextMenu,
  type ContextMenuItem,
} from '@/shared/ui';

export const CHAT_MEMBERS_SIDEBAR_WIDTH_STORAGE_KEY = 'friday.v3.chat.membersSidebarWidth';
export const CHAT_MEMBERS_NODE_EXPANDED_STORAGE_KEY = 'friday.v3.chat.membersNodeExpanded';
export const DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH = 228;
export const MIN_CHAT_MEMBERS_SIDEBAR_WIDTH = 180;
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

function readPersistedNodeExpandedMap(): Record<string, boolean> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(CHAT_MEMBERS_NODE_EXPANDED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const next: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') {
        next[key] = value;
      }
    }
    return next;
  } catch {
    return {};
  }
}

function writePersistedNodeExpandedMap(next: Record<string, boolean>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(CHAT_MEMBERS_NODE_EXPANDED_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota, private-mode, or test environment errors.
  }
}

export type GroupChatRightSidebarTab = 'members' | 'files';

type GroupChatMembersSidebarProps = {
  activeChannel?: GroupChannelSummary | null;
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
  nodes: GroupMemberNodeStatus[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  isLoading: boolean;
  onStartDm: (target: StartDmTarget) => Promise<GroupChannelSummary | null>;
  onOpenTerminal?: (session: SessionMemberItem) => void;
  onMentionMember?: (session: SessionMemberItem) => void;
  onFocusTask: (taskId: string, nodeId?: string) => void;
  onCollapse?: () => void;
  activeTab?: GroupChatRightSidebarTab;
  onActiveTabChange?: (tab: GroupChatRightSidebarTab) => void;
  selectedFilesRootPath?: string | null;
  onSelectedFilesRootPathChange?: (path: string | null) => void;
  onInsertFileReference?: (filePath: string) => void;
  onOpenTaskFile?: (filePath: string, nodeId: string) => void;
  onOpenAdHocFilesRoot?: (root: ProjectFilesRootItem) => void;
  adHocFilesRoot?: ProjectFilesRootItem | null;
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
  agentRole?: string | null;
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

function memberPriorityScore(item: SessionMemberItem): number {
  let score = taskStatusRank(item.status) * 100;
  if (item.isOwner) score += 20;
  if (item.sessionId) score += 10;
  if (item.agentId) score += 5;
  return score;
}

function pickHigherPriorityMember(
  existing: SessionMemberItem,
  candidate: SessionMemberItem,
): SessionMemberItem {
  const existingScore = memberPriorityScore(existing);
  const candidateScore = memberPriorityScore(candidate);
  if (candidateScore > existingScore) {
    return {
      ...candidate,
      agentId: candidate.agentId || existing.agentId,
      isOwner: candidate.isOwner || existing.isOwner,
    };
  }
  return {
    ...existing,
    agentId: existing.agentId || candidate.agentId,
    isOwner: existing.isOwner || candidate.isOwner,
  };
}

/**
 * Builds deduplicated node-grouped member roster for the main work group:
 * - Groups strictly by `nodeId` (`local` first, then remote nodes sorted by display name).
 * - Deduplicates by `agentId` and by normalized `displayName` within each node.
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
      || taskId === COORDINATOR_TASK_ID
      || member.agentRole?.trim() === '总控';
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
      agentRole: member.agentRole?.trim() || null,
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
    // Pass 1: deduplicate by agentId within this node.
    const byAgentId = new Map<string, SessionMemberItem>();
    const withoutAgentId: SessionMemberItem[] = [];
    for (const item of rawItems) {
      if (item.agentId) {
        const key = item.agentId.toLowerCase();
        const existing = byAgentId.get(key);
        byAgentId.set(key, existing ? pickHigherPriorityMember(existing, item) : item);
      } else {
        withoutAgentId.push(item);
      }
    }

    // Pass 2: deduplicate by normalized displayName within this node.
    const byDisplayName = new Map<string, SessionMemberItem>();
    for (const item of [...byAgentId.values(), ...withoutAgentId]) {
      const nameKey = item.displayName.trim().toLowerCase();
      const existing = byDisplayName.get(nameKey);
      byDisplayName.set(nameKey, existing ? pickHigherPriorityMember(existing, item) : item);
    }

    const deduped = Array.from(byDisplayName.values()).sort((a, b) => {
      if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
      const rankDiff = taskStatusRank(b.status) - taskStatusRank(a.status);
      if (rankDiff !== 0) return rankDiff;
      return a.displayName.localeCompare(b.displayName, 'zh-CN');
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
  members,
  unassignedTasks,
  nodes,
  agentAvatarIndex,
  isLoading,
  onStartDm,
  onOpenTerminal,
  onMentionMember,
  onFocusTask,
  onCollapse,
  activeTab,
  onActiveTabChange,
  selectedFilesRootPath = null,
  onSelectedFilesRootPathChange,
  onInsertFileReference,
  onOpenTaskFile,
  onOpenAdHocFilesRoot,
  adHocFilesRoot = null,
  isPanelActive = true,
  isComposerReadOnly = false,
}: GroupChatMembersSidebarProps) {
  const isProjectGroup = Boolean(activeChannel && isProjectGroupChannel(activeChannel));
  const isArchivedProjectGroup = Boolean(activeChannel && isArchivedProjectChannel(activeChannel));
  const isDmOnlyFilesMode = Boolean(activeChannel && activeChannel.kind === 'dm' && adHocFilesRoot);
  const projectTarget = useMemo(
    () => (isProjectGroup && activeChannel ? resolveProjectChannelTarget(activeChannel) : null),
    [activeChannel, isProjectGroup],
  );
  const canShowFilesTab = Boolean((isProjectGroup && projectTarget) || adHocFilesRoot);
  const [internalActiveTab, setInternalActiveTab] = useState<GroupChatRightSidebarTab>('members');
  const [filesRefreshVersion, setFilesRefreshVersion] = useState(0);
  const effectiveTab: GroupChatRightSidebarTab = isDmOnlyFilesMode
    ? 'files'
    : canShowFilesTab
      ? (activeTab ?? internalActiveTab)
      : 'members';
  const handleSelectTab = useCallback(
    (nextTab: GroupChatRightSidebarTab) => {
      if (!canShowFilesTab && nextTab === 'files') return;
      if (onActiveTabChange) {
        onActiveTabChange(nextTab);
      } else {
        setInternalActiveTab(nextTab);
      }
    },
    [canShowFilesTab, onActiveTabChange],
  );

  useEffect(() => {
    if (!onCollapse || effectiveTab !== 'files' || !isPanelActive) return undefined;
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
  const [editingAgent, setEditingAgent] = useState<AgentRecord | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState<number>(readPersistedSidebarWidth);
  const [isResizing, setIsResizing] = useState(false);
  const [nodeExpandedMap, setNodeExpandedMap] = useState<Record<string, boolean>>(
    readPersistedNodeExpandedMap,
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
      writePersistedNodeExpandedMap(next);
      return next;
    });
  }, []);

  const { nodes: workbenchNodes } = useNodes();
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
      const isCoordinator = isCoordinatorMemberLike({
        isOwner: session.isOwner,
        role: matchedAgent?.role ?? session.agentRole ?? authMeta?.role,
        agentId: resolvedAgentId,
        taskId: session.taskId,
      });
      return {
        nodeId,
        authMeta,
        matchedAgent,
        resolvedAgentId,
        workspaceDir,
        isCoordinator,
      };
    },
    [agentAvatarIndex, publishedAgents, tasksCtx?.localFridayTask?.taskDir],
  );

  const handleEditMemberAgent = useCallback(
    async (session: SessionMemberItem) => {
      const resolved = resolveMemberAgentContext(session);
      if (resolved.matchedAgent) {
        setEditingAgent(resolved.matchedAgent);
        return;
      }
      if (resolved.resolvedAgentId && api.agents?.get) {
        try {
          const response = await api.agents.get(resolved.resolvedAgentId, resolved.nodeId);
          if (response.ok) {
            const payload = await readApiJson<{ agent?: AgentRecord }>(response);
            if (payload.agent) {
              setEditingAgent(payload.agent);
            }
          }
        } catch {
          // Ignore non-fatal fetch failures for deleted/unreachable agents.
        }
      }
    },
    [resolveMemberAgentContext],
  );

  const handleOpenMemberWorkspaceDir = useCallback(
    (session: SessionMemberItem) => {
      const resolved = resolveMemberAgentContext(session);
      if (!resolved.workspaceDir) return;
      if (onOpenAdHocFilesRoot) {
        onOpenAdHocFilesRoot({
          id: `agent-dir:${resolved.nodeId}:${resolved.resolvedAgentId ?? session.taskId}`,
          kind: 'project-dir',
          label: `${session.displayName} · 工作目录`,
          path: resolved.workspaceDir,
          nodeId: resolved.nodeId,
        });
        return;
      }
      if (groupChatContext?.requestChatFilesDrawer) {
        groupChatContext.requestChatFilesDrawer({
          path: resolved.workspaceDir,
          label: `${session.displayName} · 工作目录`,
          nodeId: resolved.nodeId,
          mode: 'ad-hoc',
        });
        return;
      }
      if (!tasksCtx?.openRepoDrawer) return;
      tasksCtx.openRepoDrawer({
        name: session.displayName,
        path: resolved.workspaceDir,
        ...(isRemoteNode(resolved.nodeId) ? { nodeId: resolved.nodeId } : {}),
      });
    },
    [groupChatContext, onOpenAdHocFilesRoot, resolveMemberAgentContext, tasksCtx],
  );

  const handleRemoveMemberFromProject = useCallback(
    async (session: SessionMemberItem) => {
      if (!activeChannel || !isProjectGroup || isArchivedProjectGroup) return;
      const projectTarget = resolveProjectChannelTarget(activeChannel);
      const resolved = resolveMemberAgentContext(session);
      if (!projectTarget || !resolved.resolvedAgentId) return;
      if (
        typeof window !== 'undefined'
        && typeof window.confirm === 'function'
        && !window.confirm(`确认将「${session.displayName}」移出当前项目？`)
      ) {
        return;
      }
      const projectNodeId = normalizePeerId(projectTarget.nodeId);
      if (api.tasks?.removeMember) {
        await api.tasks.removeMember(projectTarget.taskId, resolved.resolvedAgentId, projectNodeId);
      }
      await Promise.allSettled([
        groupChatContext?.refreshChannels?.() ?? Promise.resolve(),
        groupChatContext?.refreshMembers?.() ?? Promise.resolve(),
        groupChatContext?.refreshAgentAvatars?.() ?? Promise.resolve(),
      ]);
    },
    [activeChannel, groupChatContext, isArchivedProjectGroup, isProjectGroup, resolveMemberAgentContext],
  );

  const handleResetMemberSession = useCallback(
    async (session: SessionMemberItem) => {
      const resolved = resolveMemberAgentContext(session);
      if (!resolved.resolvedAgentId) return;
      if (
        typeof window !== 'undefined'
        && typeof window.confirm === 'function'
        && !window.confirm(`确认重置「${session.displayName}」的会话？重置后下次唤醒将开启全新对话。`)
      ) {
        return;
      }
      if (api.agents?.resetSession) {
        await api.agents.resetSession(resolved.resolvedAgentId, resolved.nodeId);
      }
      await Promise.allSettled([
        groupChatContext?.refreshMembers?.() ?? Promise.resolve(),
        groupChatContext?.refreshChannels?.() ?? Promise.resolve(),
        groupChatContext?.refreshAgentAvatars?.() ?? Promise.resolve(),
      ]);
    },
    [groupChatContext, resolveMemberAgentContext],
  );

  const handleArchiveOrDeleteMember = useCallback(
    async (session: SessionMemberItem) => {
      const resolved = resolveMemberAgentContext(session);
      if (!resolved.resolvedAgentId || resolved.isCoordinator) return;
      const isAlreadyArchived = resolved.matchedAgent?.status === 'archived';
      const confirmMsg = isAlreadyArchived
        ? `确认彻底删除员工「${session.displayName}」？此操作不可撤销。`
        : `确认归档员工「${session.displayName}」？归档后该员工将从活跃列表与项目群中移出。`;
      if (
        typeof window !== 'undefined'
        && typeof window.confirm === 'function'
        && !window.confirm(confirmMsg)
      ) {
        return;
      }
      if (isAlreadyArchived) {
        if (api.agents?.delete) {
          await api.agents.delete(resolved.resolvedAgentId, resolved.nodeId);
        }
      } else if (api.agents?.update) {
        await api.agents.update(resolved.resolvedAgentId, { status: 'archived' }, resolved.nodeId);
      }
      await Promise.allSettled([
        groupChatContext?.refreshMembers?.() ?? Promise.resolve(),
        groupChatContext?.refreshChannels?.() ?? Promise.resolve(),
        groupChatContext?.refreshAgentAvatars?.() ?? Promise.resolve(),
      ]);
    },
    [groupChatContext, resolveMemberAgentContext],
  );

  const memberContextMenuItems = useMemo<ContextMenuItem[]>(() => {
    const session = memberContextMenu.state?.data;
    if (!session) return [];

    const resolved = resolveMemberAgentContext(session);
    const isNodeOffline =
      isRemoteNodeOffline(resolved.nodeId, offlineRemoteNodeIds)
      || Boolean(tasksCtx?.snapshotsByNode?.[resolved.nodeId]?.isOffline)
      || Boolean(tasksCtx?.getNodeSnapshot?.(resolved.nodeId)?.isOffline);
    const canInspectAgent = Boolean(resolved.matchedAgent || resolved.resolvedAgentId);

    // Strictly read-only context menu for historical members inside archived project groups.
    if (isArchivedProjectGroup) {
      return [
        {
          id: 'view-agent-detail',
          label: isNodeOffline ? '查看员工详情（节点离线）' : '查看员工详情',
          icon: <UserRound className="h-3.5 w-3.5" />,
          disabled: isNodeOffline || !canInspectAgent,
          onSelect: () => handleEditMemberAgent(session),
        },
        {
          id: 'start-dm',
          label: '发起私聊',
          icon: <MessageSquare className="h-3.5 w-3.5" />,
          onSelect: () => handleStartSessionDm(session),
        },
      ];
    }

    const items: ContextMenuItem[] = [
      {
        id: 'open-terminal',
        label: isNodeOffline ? '打开终端（节点离线）' : '打开终端',
        icon: <Terminal className="h-3.5 w-3.5" />,
        disabled: isNodeOffline,
        onSelect: () => handleOpenSessionTerminal(session),
      },
      {
        id: 'start-dm',
        label: '发起私聊',
        icon: <MessageSquare className="h-3.5 w-3.5" />,
        onSelect: () => handleStartSessionDm(session),
      },
    ];

    if (onMentionMember) {
      items.push({
        id: 'mention-member',
        label: isNodeOffline ? '在群里 @Ta（节点离线）' : '在群里 @Ta',
        icon: <AtSign className="h-3.5 w-3.5" />,
        disabled: isNodeOffline,
        onSelect: () => onMentionMember(session),
      });
    }

    items.push(
      { type: 'separator', id: 'sep-member-info' },
      {
        id: 'edit-agent',
        label: isNodeOffline ? '查看 / 编辑员工信息（节点离线）' : '查看 / 编辑员工信息',
        icon: <UserRound className="h-3.5 w-3.5" />,
        disabled: isNodeOffline || !canInspectAgent,
        onSelect: () => handleEditMemberAgent(session),
      },
      {
        id: 'open-agent-workspace',
        label: isNodeOffline ? '查看员工工作目录（节点离线）' : '查看员工工作目录',
        icon: <FolderOpen className="h-3.5 w-3.5" />,
        disabled: isNodeOffline || !resolved.workspaceDir,
        onSelect: () => handleOpenMemberWorkspaceDir(session),
      },
    );

    if (isProjectGroup && !isArchivedProjectGroup && resolved.resolvedAgentId) {
      items.push({
        id: 'remove-from-project',
        label: isNodeOffline ? '移出当前项目（节点离线）' : '移出当前项目',
        icon: <UserMinus className="h-3.5 w-3.5" />,
        disabled: isNodeOffline,
        onSelect: () => handleRemoveMemberFromProject(session),
      });
    }

    items.push(
      { type: 'separator', id: 'sep-member-danger' },
      {
        id: 'reset-session',
        label: isNodeOffline ? '重置会话（节点离线）' : '重置会话（新开对话）',
        icon: <RotateCcw className="h-3.5 w-3.5" />,
        disabled: isNodeOffline || !resolved.resolvedAgentId,
        onSelect: () => handleResetMemberSession(session),
      },
      {
        id: 'archive-or-delete-agent',
        label: resolved.isCoordinator
          ? '归档 / 删除员工（总控不可删）'
          : isNodeOffline
            ? '归档 / 删除员工（节点离线）'
            : '归档 / 删除员工',
        icon: <Archive className="h-3.5 w-3.5" />,
        danger: true,
        disabled: resolved.isCoordinator || isNodeOffline || !resolved.resolvedAgentId,
        onSelect: () => handleArchiveOrDeleteMember(session),
      },
    );

    return items;
  }, [
    handleArchiveOrDeleteMember,
    handleEditMemberAgent,
    handleOpenMemberWorkspaceDir,
    handleOpenSessionTerminal,
    handleRemoveMemberFromProject,
    handleResetMemberSession,
    handleStartSessionDm,
    isArchivedProjectGroup,
    isProjectGroup,
    memberContextMenu.state?.data,
    offlineRemoteNodeIds,
    onMentionMember,
    resolveMemberAgentContext,
    tasksCtx,
  ]);

  const renderSessionRow = (session: SessionMemberItem, nodeOffline = false) => {
    const isOffline = nodeOffline || session.status === 'offline';
    const effectiveStatus = nodeOffline ? 'offline' : session.status;
    const statusLabel = nodeOffline ? '节点离线' : getTaskStatusLabel(session.status);
    const providerTag = session.provider ? session.provider.toUpperCase() : null;
    const sessionAvatarId = resolveSessionAvatarId(session);
    const resolvedPokemon =
      getPokemonAvatarById(sessionAvatarId)
      ?? getPokemonAvatarForTask(session.taskId, session.nodeId, session.displayName, session.sessionId);
    const easterEggTitle = getPokemonEasterEggTitle(resolvedPokemon.id);
    const rowTitle = [
      session.displayName,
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
        data-member-status={effectiveStatus}
        data-node-offline={nodeOffline ? 'true' : 'false'}
        title={rowTitle}
        onContextMenu={(event) => memberContextMenu.open(event, session)}
        className={`group relative flex items-center gap-1 rounded-lg px-1.5 py-0.5 transition-colors ${
          nodeOffline ? 'opacity-70' : 'hover:bg-accent/70'
        }`}
      >
        <button
          type="button"
          disabled={nodeOffline}
          aria-label={
            nodeOffline
              ? `${session.displayName}（节点离线，暂不可打开终端）`
              : `打开 ${session.displayName} 终端`
          }
          title={nodeOffline ? `${rowTitle} · 所属节点已离线` : `${rowTitle} · 点击打开终端`}
          onClick={() => {
            if (!nodeOffline) handleOpenSessionTerminal(session);
          }}
          className={`flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 ${
            nodeOffline ? 'cursor-not-allowed' : 'cursor-pointer'
          }`}
        >
          <span aria-hidden="true" className={nodeOffline ? 'shrink-0 grayscale' : 'shrink-0'}>
            <PokemonAvatar
              taskId={session.taskId}
              nodeId={session.nodeId}
              sessionId={session.sessionId}
              avatarPokemonId={sessionAvatarId}
              label={session.displayName}
              size="xs"
              status={effectiveStatus}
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
                data-testid={`member-easter-egg-badge-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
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
            title={nodeOffline ? '查看单聊历史（离线只读）' : '发起单聊'}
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
          className="flex w-full items-center justify-between gap-1.5 rounded-md bg-muted/45 px-1.5 py-1 text-left transition-colors hover:bg-accent/60"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {isExpanded ? (
              <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
            )}
            <span
              data-testid={`chat-members-node-platform-${group.nodeId}`}
              className={`font-pixel shrink-0 rounded-[2px] border px-1 py-0.5 text-[8px] leading-none ${
                group.isOffline
                  ? 'border-border/75 bg-muted/75 text-muted-foreground'
                  : group.isRemote
                    ? 'border-amber-500/45 bg-amber-500/12 text-amber-600 dark:text-amber-300'
                    : 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300'
              }`}
            >
              {group.platformBadge}
            </span>
            <span
              className={`truncate text-[11px] font-semibold ${
                group.isOffline ? 'text-muted-foreground' : 'text-foreground/90'
              }`}
            >
              {group.nodeName}
            </span>
            {group.isOffline && (
              <span
                data-testid={`chat-members-node-offline-${group.nodeId}`}
                className="shrink-0 rounded-[2px] border border-border/75 bg-muted/75 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
              >
                离线
              </span>
            )}
          </div>
          <span
            data-testid={`chat-members-node-count-${group.nodeId}`}
            title={`在线 ${group.onlineCount} / 共 ${group.members.length} 人`}
            className="font-pixel shrink-0 text-[9px] tabular-nums text-muted-foreground/80"
          >
            {group.onlineCount > 0 ? `${group.onlineCount}/${group.members.length}` : group.members.length}
          </span>
        </button>

        {isExpanded && (
          <div className="space-y-0.5 pl-0.5">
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
    const statusLabel = isNodeOffline ? '节点离线' : getTaskStatusLabel(session.status);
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

    const rowBody = (
      <>
        <span aria-hidden="true" className="shrink-0">
          <PokemonAvatar
            taskId={session.taskId}
            nodeId={session.nodeId}
            sessionId={session.sessionId}
            avatarPokemonId={sessionAvatarId}
            label={session.displayName}
            size="xs"
            status={isArchivedProjectGroup ? null : isNodeOffline ? 'offline' : session.status}
          />
        </span>

        <div className="flex min-w-0 flex-1 items-center gap-1">
          <span
            className={`truncate text-xs leading-tight ${
              isArchivedProjectGroup || isOffline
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
          {!isArchivedProjectGroup && isNodeOffline && (
            <span
              data-testid={`project-member-offline-badge-${session.nodeId}-${session.agentId || session.taskId}`}
              className="shrink-0 rounded-[2px] border border-border/70 bg-muted/70 px-1 py-0.5 text-[9px] leading-none text-muted-foreground"
            >
              离线
            </span>
          )}
        </div>
      </>
    );

    return (
      <div
        key={session.key}
        data-testid={`chat-member-row-${session.nodeId}-${session.taskId}-${session.sessionId || session.agentId || 'task'}`}
        data-member-id={session.memberId ?? ''}
        data-member-status={isNodeOffline ? 'offline' : session.status}
        data-node-offline={isNodeOffline ? 'true' : 'false'}
        title={rowTitle}
        onContextMenu={(event) => memberContextMenu.open(event, session)}
        className={`group relative flex items-center gap-1 rounded-lg px-1.5 py-0.5 transition-colors ${
          isArchivedProjectGroup || isNodeOffline ? '' : 'hover:bg-accent/70'
        }`}
      >
        {isArchivedProjectGroup ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left">
            {rowBody}
          </div>
        ) : (
          <button
            type="button"
            disabled={isNodeOffline}
            aria-label={
              isNodeOffline
                ? `${session.displayName}（节点离线，暂不可打开终端）`
                : `打开 ${session.displayName} 终端`
            }
            title={
              isNodeOffline
                ? `${rowTitle} · 所属节点已离线，暂不可打开终端`
                : `${rowTitle} · 点击打开终端`
            }
            onClick={() => {
              if (!isNodeOffline) handleOpenSessionTerminal(session);
            }}
            className={`flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 ${
              isNodeOffline ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
            }`}
          >
            {rowBody}
          </button>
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
              className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <PixelChatIcon className="h-3 w-3" />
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
      className="relative flex h-full shrink-0 flex-col border-l border-border/60 bg-card/45"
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

      <header className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-border/60 px-2.5">
        {isDmOnlyFilesMode ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-semibold text-foreground">文件</span>
          </div>
        ) : canShowFilesTab ? (
          <div
            role="tablist"
            aria-label="项目群右侧面板"
            className="flex h-full min-w-0 items-stretch gap-3"
          >
            <button
              type="button"
              role="tab"
              data-testid="group-chat-right-tab-members"
              aria-selected={effectiveTab === 'members'}
              onClick={() => handleSelectTab('members')}
              className={`-mb-px inline-flex h-full min-w-0 items-center gap-1 border-b-2 text-xs transition-colors focus:outline-none ${
                effectiveTab === 'members'
                  ? 'border-primary font-semibold text-foreground'
                  : 'border-transparent font-normal text-muted-foreground hover:text-foreground'
              }`}
            >
              <span
                data-testid={isProjectGroup ? 'project-group-members-heading' : undefined}
                className="truncate"
              >
                {isProjectGroup
                  ? (isArchivedProjectGroup ? `历史成员 (${projectMembers.length})` : `成员 (${projectMembers.length})`)
                  : '成员'}
              </span>
              {isProjectGroup && isArchivedProjectGroup && (
                <span
                  data-testid="project-group-members-readonly-badge"
                  className="shrink-0 rounded-[2px] border border-border/80 bg-muted/85 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
                >
                  只读
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="group-chat-right-tab-files"
              aria-selected={effectiveTab === 'files'}
              onClick={() => handleSelectTab('files')}
              className={`-mb-px inline-flex h-full shrink-0 items-center border-b-2 text-xs transition-colors focus:outline-none ${
                effectiveTab === 'files'
                  ? 'border-primary font-semibold text-foreground'
                  : 'border-transparent font-normal text-muted-foreground hover:text-foreground'
              }`}
            >
              文件
            </button>
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="text-xs font-semibold text-foreground">成员</span>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-0.5">
          {canShowFilesTab && effectiveTab === 'files' && (
            <button
              type="button"
              data-testid="group-chat-files-refresh"
              aria-label="刷新文件列表"
              title="刷新文件列表"
              onClick={() => setFilesRefreshVersion((prev) => prev + 1)}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          )}
          {onCollapse && (
            <button
              type="button"
              data-testid="group-chat-members-sidebar-collapse"
              aria-label="收起群成员"
              title={effectiveTab === 'files' ? '收起面板 (Esc)' : '收起群成员'}
              onClick={onCollapse}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <PixelChevronsRightIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </header>

      {canShowFilesTab && effectiveTab === 'files' && (projectTarget || adHocFilesRoot) ? (
        <GroupChatProjectFilesPanel
          projectTaskId={projectTarget?.taskId ?? ''}
          projectNodeId={adHocFilesRoot?.nodeId ?? projectTarget?.nodeId ?? 'local'}
          selectedRootPath={adHocFilesRoot ? adHocFilesRoot.path : selectedFilesRootPath}
          onSelectedRootPathChange={onSelectedFilesRootPathChange}
          refreshVersion={filesRefreshVersion}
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
      ) : (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-1.5 pb-2.5 pt-1.5">
          {isProjectGroup ? (
            projectMembers.length > 0 ? (
              <div data-testid="project-members-list" className="space-y-0.5">
                {projectMembers.map(renderProjectMemberRow)}
              </div>
            ) : (
              <div className="px-2 py-6 text-center text-[11px] text-muted-foreground">
                {isLoading ? '正在加载项目群成员…' : isArchivedProjectGroup ? '暂无历史参与记录' : '该项目群暂无成员'}
              </div>
            )
          ) : globalNodeGroups.length > 0 ? (
            <div data-testid="members-flat-list" className="space-y-2">
              {globalNodeGroups.map(renderNodeGroup)}
            </div>
          ) : (
            <div className="px-2 py-6 text-center text-[11px] text-muted-foreground">
              {isLoading ? '正在查询实时成员…' : '暂无活跃成员'}
            </div>
          )}
        </div>
      )}

      <AppContextMenu
        anchor={memberContextMenu.state?.anchor ?? null}
        items={memberContextMenuItems}
        onClose={memberContextMenu.close}
        ariaLabel="成员操作菜单"
        testId="chat-member-context-menu"
      />

      <ChatAgentEditModalHost
        agent={editingAgent}
        onClose={() => setEditingAgent(null)}
        onMutated={() => {
          void groupChatContext?.refreshMembers?.();
          void groupChatContext?.refreshChannels?.();
        }}
      />
    </aside>
  );
});

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArchiveRestore,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FolderOpen,
  Info,
  MessageSquarePlus,
  Pin,
  PinOff,
  Terminal,
  UserRound,
} from 'lucide-react';

import { compareHlc, parseCanonicalAgentKey, parseCanonicalDmChannelId } from '@shared/sync-contract';
import type { AgentRecord } from '@/modules/agents';
import {
  isArchivedAgentTarget,
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  normalizeAvatarNodeId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  formatOwnerDisplayName,
  getMemberBusyKey,
  isAgentToAgentDmChannel,
  isArchivedProjectChannel,
  isProjectGroupChannel,
  resolveBusyChannelByMember,
  resolveChannelDisplay,
  resolveChannelOwnerNodeId,
  resolveProjectChannelTarget,
  stripMarkdownForPreview,
} from '@/modules/group-chat/channelDisplay';
import {
  ChatAgentDetailDrawerHost,
  ChatAgentEditModalHost,
  ChatConfirmActionModal,
  ChatProjectDetailDrawerHost,
  type ChatConfirmActionSpec,
  type ChatProjectDetailTarget,
} from '@/modules/group-chat/ChatContextActionModals';
import {
  findMatchingAgentRecord,
  resolveProjectDirectoryPath,
  usePublishedAgentsSnapshot,
  useTasksSafe,
} from '@/modules/group-chat/chatContextMenuHelpers';
import {
  GroupChannelAvatar,
  PokemonAvatar,
  readAvatarPokemonId,
} from '@/modules/group-chat/GroupChatAvatar';
import '@/modules/group-chat/groupChatMarkdown.css';
import {
  getPokemonAvatarById,
  getPokemonAvatarForTask,
  getPokemonEasterEggTitle,
} from '@/modules/group-chat/pokemonAvatars';
import { useNodes } from '@/modules/nodes';
import { api, readApiJson } from '@/shared/api';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
  toSupportedProvider,
} from '@/shared/nodeRouting';
import {
  AppContextMenu,
  PixelCloseIcon,
  PixelDinoMark,
  PixelPinIcon,
  PixelPinOffIcon,
  PixelSearchIcon,
  useContextMenu,
  type ContextMenuItem,
} from '@/shared/ui';
import {
  GROUP_MAIN_CHANNEL_ID,
  useGroupChatDraftsOptional,
  useGroupChatOptional,
  type ChannelComposerDraft,
  type StartDmTarget,
} from '@/modules/group-chat/context/GroupChatContext';
import { isChannelHidden, useHiddenChannels } from '@/modules/group-chat/hiddenChannelsStore';
import { usePinnedDmChannels } from '@/modules/group-chat/pinnedChannelsStore';
import {
  buildOfflineRemoteNodeIdSet,
  formatStructuredMentionPreview,
  isRemoteNodeOffline,
  resolveNodeMachineBadge,
} from '@/modules/group-chat/structuredMentions';
import {
  getTaskStatusLabel,
  groupSessionMembersByTask,
  type SessionMemberItem,
} from '@/modules/group-chat/taskMemberAggregation';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
  GroupMessageSearchChannelSummary,
  GroupMessageSearchPayload,
  GroupUnassignedTaskRecord,
} from '@/shared/types';

type GroupChatChannelSidebarProps = {
  channels: GroupChannelSummary[];
  activeChannelId: string | null;
  members: GroupMemberRecord[];
  unassignedTasks: GroupUnassignedTaskRecord[];
  nodes?: readonly GroupMemberNodeStatus[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  onlineMemberCount: number;
  /** Optional loaded per-channel messages for accurate last-sender busy attribution across DM channels. */
  messagesByChannel?: Record<string, GroupMessage[]>;
  /** Optional per-channel unsent composer drafts to surface a `[草稿]` badge on inactive channels. */
  draftsByChannel?: Record<string, ChannelComposerDraft>;
  onSelectChannel: (channelId: string) => void;
  onStartDm: (target: StartDmTarget) => Promise<GroupChannelSummary | null>;
  /** When true, fills the host left sidebar cleanly without fixed 244px width or duplicate right border. */
  embedded?: boolean;
  /** When true, hides the permanent internal search bar and places the DM launcher on the DM section header row. */
  hideSearchBar?: boolean;
  /** Optional external search query controlled by the 40px top bar magnifier in SidebarHeader. */
  externalSearchQuery?: string;
  /** Optional controlled state for the "+ 发起单聊" popover (used when desktop drawer header owns the trigger). */
  pickerOpen?: boolean;
  /** Callback invoked when controlled picker open state changes. */
  onPickerOpenChange?: (open: boolean) => void;
  /** When true, omits the duplicate inline "+" button on the "单聊 (N)" row (desktop drawer header renders it). */
  hideInlineNewDmButton?: boolean;
};

export const CHAT_SIDEBAR_NODE_EXPANDED_STORAGE_KEY = 'friday.v3.chat.sidebarNodeExpanded';

function readPersistedChatNodeExpandedMap(): Record<string, boolean> {
  if (typeof window === 'undefined' || !window.localStorage) {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(CHAT_SIDEBAR_NODE_EXPANDED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writePersistedChatNodeExpandedMap(state: Record<string, boolean>): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(CHAT_SIDEBAR_NODE_EXPANDED_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or restricted storage errors.
  }
}

function formatSidebarChannelTitle(title: string, isProjectGroup: boolean): string {
  if (!isProjectGroup) return title;
  const stripped = title.replace(/\s*[·•]\s*项目群\s*$/, '').trim();
  return stripped || title;
}

function isEmptyUnreadDmChannel(channel: GroupChannelSummary): boolean {
  if (channel.id === GROUP_MAIN_CHANNEL_ID || isProjectGroupChannel(channel)) {
    return false;
  }
  const hasMessageAt = Boolean(channel.lastMessageAt?.trim());
  const hasMessagePreview = Boolean(channel.lastMessagePreview?.trim());
  const hasUnread = (channel.unreadCount ?? 0) > 0;
  return !hasMessageAt && !hasMessagePreview && !hasUnread;
}

type ChatNodeChannelGroup = {
  nodeId: string;
  label: string;
  isRemote: boolean;
  isOffline: boolean;
  platformBadge: string;
  projectChannels: GroupChannelSummary[];
  dmChannels: GroupChannelSummary[];
  archivedChannels: GroupChannelSummary[];
  totalActiveCount: number;
  unreadCount: number;
};

function formatShortChannelTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

const STATIC_SENDER_NAMES = new Set(['我', '老板', '用户', '系统提示']);

type ParticipantWithAgentId = GroupChannelSummary['participants'][number] & {
  agentId?: string | null;
};

function resolveParticipantLatestName(
  participant: GroupChannelSummary['participants'][number],
  agentAvatarIndex?: AgentAvatarIndex | null,
): string | null {
  const isOwner = participant.kind === 'owner' || participant.taskId === COORDINATOR_TASK_ID;
  const pWithMeta = participant as ParticipantWithAgentId;
  const meta = lookupAuthoritativeAgentMeta(
    {
      nodeId: participant.nodeId,
      agentId: pWithMeta.agentId,
      taskId: isOwner ? COORDINATOR_TASK_ID : participant.taskId,
      sessionId: participant.sessionId,
    },
    agentAvatarIndex,
  );
  if (meta?.name?.trim()) {
    return meta.name.trim();
  }
  if (isOwner) {
    const cleanLabel = participant.label?.trim();
    if (cleanLabel && cleanLabel !== COORDINATOR_TASK_ID && cleanLabel !== '星期五') {
      return cleanLabel;
    }
    return formatOwnerDisplayName(participant.sessionLabel);
  }
  return participant.label?.trim() || participant.sessionLabel?.trim() || null;
}

function doesParticipantMatchLegacySenderName(
  participant: GroupChannelSummary['participants'][number],
  rawSenderName: string,
): boolean {
  const pWithMeta = participant as ParticipantWithAgentId;
  const candidates = new Set<string>();
  const push = (value?: string | null) => {
    const trimmed = value?.trim();
    if (trimmed) candidates.add(trimmed);
  };
  push(participant.label);
  push(participant.sessionLabel);
  push(participant.taskTitle);
  push(participant.taskId);
  push(pWithMeta.agentId);
  if (participant.taskTitle?.trim() && participant.sessionLabel?.trim()) {
    push(`${participant.taskTitle.trim()} · ${participant.sessionLabel.trim()}`);
    push(`${participant.taskTitle.trim()}-${participant.sessionLabel.trim()}`);
  }
  if (participant.kind === 'owner' || participant.taskId === COORDINATOR_TASK_ID) {
    push('星期五');
    if (participant.sessionLabel?.trim()) {
      const formatted = formatOwnerDisplayName(participant.sessionLabel);
      push(formatted);
      if (formatted.startsWith('星期五 · ')) {
        push(`星期五-${formatted.slice('星期五 · '.length)}`);
      }
    }
  }
  return candidates.has(rawSenderName);
}

function resolveLastSenderDisplayName(
  channel: GroupChannelSummary,
  display: ReturnType<typeof resolveChannelDisplay>,
  agentAvatarIndex?: AgentAvatarIndex | null,
  messagesByChannel?: Record<string, GroupMessage[]>,
  knownUserDisplayNames?: ReadonlySet<string>,
  members?: readonly GroupMemberRecord[],
): string | null {
  const rawSender = channel.lastSenderName?.trim() || '';
  if (!rawSender) return null;

  const userParticipantLabel =
    channel.participants.find((p) => p.kind === 'user')?.label?.trim() || null;

  // 1. When messages for this channel are already loaded, resolve directly from the latest message's authoritative identity.
  const loaded = messagesByChannel?.[channel.id];
  if (loaded && loaded.length > 0) {
    const lastMsg = loaded[loaded.length - 1];
    if (lastMsg?.senderType === 'user') {
      const msgSender = lastMsg.senderName?.trim() || '';
      if (msgSender && msgSender !== '我') return msgSender;
      return userParticipantLabel || msgSender || rawSender;
    }
    if (lastMsg?.senderType === 'system') {
      return lastMsg.senderName?.trim() || rawSender;
    }
    if (lastMsg && (lastMsg.senderType === 'member' || lastMsg.senderType === 'owner')) {
      const msgNode = normalizeAvatarNodeId(lastMsg.nodeId);
      const meta = lookupAuthoritativeAgentMeta(
        {
          nodeId: msgNode,
          taskId: lastMsg.senderType === 'owner' ? COORDINATOR_TASK_ID : lastMsg.taskId,
          sessionId: lastMsg.sessionId,
        },
        agentAvatarIndex,
      );
      if (meta?.name?.trim()) {
        return meta.name.trim();
      }
      const matchedParticipant = channel.participants.find((p) => {
        if (p.kind === 'user') return false;
        if (normalizeAvatarNodeId(p.nodeId) !== msgNode) return false;
        if (lastMsg.sessionId?.trim() && p.sessionId?.trim()) {
          return p.sessionId.trim().toLowerCase() === lastMsg.sessionId.trim().toLowerCase();
        }
        return Boolean(lastMsg.taskId && p.taskId === lastMsg.taskId);
      });
      if (matchedParticipant) {
        const latestName = resolveParticipantLatestName(matchedParticipant, agentAvatarIndex);
        if (latestName) return latestName;
      }
    }
  }

  // 1b. Preserve boss / custom user display name (e.g. "黄皮耗子") and system senders without falling through to DM peer rename fallback.
  if (userParticipantLabel && rawSender === userParticipantLabel) {
    return userParticipantLabel;
  }
  if (knownUserDisplayNames?.has(rawSender)) {
    return rawSender;
  }
  if (STATIC_SENDER_NAMES.has(rawSender)) {
    if (rawSender === '我' && userParticipantLabel) {
      return userParticipantLabel;
    }
    return rawSender;
  }

  // 2. Match against channel participants whose `label` is already hydrated with the latest agent name.
  const agentParticipants = channel.participants.filter((p) => p.kind !== 'user');
  const directMatch = agentParticipants.find((p) => doesParticipantMatchLegacySenderName(p, rawSender));
  if (directMatch) {
    const latestName = resolveParticipantLatestName(directMatch, agentAvatarIndex);
    if (latestName) return latestName;
  }

  // 3. In a 1v1 User ↔ Agent DM, any non-user/non-system sender must be that sole peer (handles historical renames seamlessly).
  if (display.avatarMode === 'single' && display.primaryAgent) {
    const latestName = resolveParticipantLatestName(display.primaryAgent, agentAvatarIndex);
    if (latestName) return latestName;
  }

  // 4. In a Friday ↔ Agent 2-agent DM, a non-Friday sender must be the sole non-owner peer.
  if (display.avatarMode === 'dual' && display.primaryAgent && display.secondaryAgent) {
    const primaryIsOwner = display.primaryAgent.kind === 'owner' || display.primaryAgent.taskId === COORDINATOR_TASK_ID;
    const primaryOwnerName = primaryIsOwner
      ? resolveParticipantLatestName(display.primaryAgent, agentAvatarIndex)
      : null;
    if (primaryIsOwner && !rawSender.startsWith('星期五') && rawSender !== primaryOwnerName) {
      const latestName = resolveParticipantLatestName(display.secondaryAgent, agentAvatarIndex);
      if (latestName) return latestName;
    }
  }

  // 4b. When `lastSenderName` holds a legacy task title (e.g. a member's `primaryProjectTitle`
  // or `taskTitle` recorded before agent-name unification), map it via live members / participants.
  const participantAgentIds = new Set(
    agentParticipants
      .map((p) => (p as ParticipantWithAgentId).agentId?.trim())
      .filter((id): id is string => Boolean(id)),
  );
  const participantSessionIds = new Set(
    agentParticipants
      .map((p) => p.sessionId?.trim().toLowerCase())
      .filter((sid): sid is string => Boolean(sid)),
  );
  const participantTaskKeys = new Set(
    agentParticipants
      .filter((p) => Boolean(p.taskId?.trim()))
      .map((p) => `${normalizeAvatarNodeId(p.nodeId)}:${p.taskId!.trim()}`),
  );

  if (Array.isArray(members) && members.length > 0) {
    const matchedMembers = members.filter((m) => {
      const mTaskTitle = m.taskTitle?.trim();
      const mTaskId = m.taskId?.trim();
      const mSessionLabel = m.sessionLabel?.trim();
      return (
        (mTaskTitle && mTaskTitle === rawSender)
        || (mTaskId && mTaskId === rawSender)
        || (mSessionLabel && mSessionLabel === rawSender)
      );
    });
    const scopedMember =
      matchedMembers.find((m) => {
        const mAgentId = m.agentId?.trim();
        const mSid = m.sessionId?.trim().toLowerCase();
        const mTaskKey = `${normalizeAvatarNodeId(m.nodeId)}:${m.taskId?.trim() || ''}`;
        return (
          (mAgentId && participantAgentIds.has(mAgentId))
          || (mSid && participantSessionIds.has(mSid))
          || participantTaskKeys.has(mTaskKey)
        );
      })
      ?? (matchedMembers.length === 1 ? matchedMembers[0] : undefined);
    if (scopedMember) {
      const isOwnerMember = scopedMember.role === 'owner' || scopedMember.taskId === COORDINATOR_TASK_ID;
      const meta = lookupAuthoritativeAgentMeta(
        {
          nodeId: scopedMember.nodeId,
          agentId: scopedMember.agentId,
          taskId: isOwnerMember ? COORDINATOR_TASK_ID : scopedMember.taskId,
          sessionId: scopedMember.sessionId,
        },
        agentAvatarIndex,
      );
      if (meta?.name?.trim()) {
        return meta.name.trim();
      }
      if (scopedMember.sessionLabel?.trim() && scopedMember.sessionLabel.trim() !== rawSender) {
        return scopedMember.sessionLabel.trim();
      }
    }
  }

  // 5. Fallback: if rawSender was an old raw agentId or legacy primaryProjectTitle/Id in the full-network index, resolve its latest agent name.
  if (agentAvatarIndex?.metaByAgentId) {
    let fallbackProjectMatchName: string | null = null;
    for (const meta of agentAvatarIndex.metaByAgentId.values()) {
      const cleanName = meta.name?.trim();
      if (!cleanName) continue;
      if (meta.id === rawSender) {
        return cleanName;
      }
      if (
        meta.primaryProjectTitle?.trim() === rawSender
        || meta.primaryProjectId?.trim() === rawSender
      ) {
        const inChannel =
          participantAgentIds.has(meta.id)
          || (meta.sessionId ? participantSessionIds.has(meta.sessionId.trim().toLowerCase()) : false);
        if (inChannel) {
          return cleanName;
        }
        if (!fallbackProjectMatchName) {
          fallbackProjectMatchName = cleanName;
        }
      }
    }
    if (fallbackProjectMatchName) {
      return fallbackProjectMatchName;
    }
  }

  return rawSender;
}

/** Left column of the 3-column desktop IM workspace: channel search, + DM launcher, pinned main group, and transparent DM list. */
export const GroupChatChannelSidebar = memo(function GroupChatChannelSidebar({
  channels,
  activeChannelId,
  members,
  unassignedTasks,
  nodes,
  agentAvatarIndex,
  onlineMemberCount,
  messagesByChannel,
  draftsByChannel,
  onSelectChannel,
  onStartDm,
  embedded = false,
  hideSearchBar = false,
  externalSearchQuery,
  pickerOpen: controlledPickerOpen,
  onPickerOpenChange,
  hideInlineNewDmButton = false,
}: GroupChatChannelSidebarProps) {
  const draftsContext = useGroupChatDraftsOptional();
  const groupChatContext = useGroupChatOptional();
  const tasksCtx = useTasksSafe();
  const publishedAgents = usePublishedAgentsSnapshot();
  const { nodes: workbenchNodes, selfPeerId } = useNodes();
  const channelContextMenu = useContextMenu<GroupChannelSummary>();
  const [projectDetailTarget, setProjectDetailTarget] = useState<ChatProjectDetailTarget | null>(null);
  const [detailAgent, setDetailAgent] = useState<AgentRecord | null>(null);
  const [editingAgent, setEditingAgent] = useState<AgentRecord | null>(null);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<ChatConfirmActionSpec | null>(null);
  const effectiveDraftsByChannel = draftsByChannel ?? draftsContext?.draftsByChannel;
  const effectiveNodes = useMemo(
    () => nodes ?? groupChatContext?.memberNodes ?? [],
    [groupChatContext?.memberNodes, nodes],
  );
  const offlineRemoteNodeIds = useMemo(
    () => buildOfflineRemoteNodeIdSet(effectiveNodes, workbenchNodes),
    [effectiveNodes, workbenchNodes],
  );
  const hasMultipleNodes = useMemo(() => {
    if (effectiveNodes.length > 1 || workbenchNodes.length > 1) return true;
    const distinctNodes = new Set<string>();
    for (const member of members) {
      distinctNodes.add(normalizeAvatarNodeId(member.nodeId));
    }
    for (const channel of channels) {
      for (const participant of channel.participants) {
        if (participant.kind !== 'user') {
          distinctNodes.add(normalizeAvatarNodeId(participant.nodeId));
        }
      }
    }
    return distinctNodes.size > 1;
  }, [channels, effectiveNodes.length, members, workbenchNodes.length]);
  // Filters the channel list by title or participant names when using the internal search bar.
  const [internalSearchQuery, setInternalSearchQuery] = useState('');
  const effectiveSearchQuery = externalSearchQuery !== undefined ? externalSearchQuery : internalSearchQuery;
  const [messageSearchSummary, setMessageSearchSummary] = useState<GroupMessageSearchChannelSummary[]>([]);
  const [messageSearchLoading, setMessageSearchLoading] = useState(false);
  const messageSearchSeqRef = useRef(0);
  const messageSearchAbortRef = useRef<AbortController | null>(null);
  // Controls the floating "+ 发起单聊" picker popover (supports controlled mode from desktop drawer header).
  const [internalPickerOpen, setInternalPickerOpen] = useState(false);
  const pickerOpen = controlledPickerOpen !== undefined ? controlledPickerOpen : internalPickerOpen;
  const setPickerOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(pickerOpen) : next;
    if (onPickerOpenChange) {
      onPickerOpenChange(resolved);
    } else {
      setInternalPickerOpen(resolved);
    }
  };
  // Filters targets inside the "+ 发起单聊" picker popover.
  const [pickerQuery, setPickerQuery] = useState('');
  // Tracks which target key is currently opening a DM channel.
  const [startingKey, setStartingKey] = useState<string | null>(null);
  // Tracks manual expansion of each node's nested "已归档" subsection (collapsed by default).
  const [archivedExpandedByNode, setArchivedExpandedByNode] = useState<Record<string, boolean>>({});
  const toggleNodeArchivedCollapse = (nodeId: string) => {
    setArchivedExpandedByNode((prev) => ({ ...prev, [nodeId]: !prev[nodeId] }));
  };
  // Collapsible "员工协作（旁观）" section for agent-to-agent DMs (collapsed by default to reduce noise).
  const [oversightExpanded, setOversightExpanded] = useState<boolean>(false);
  const [trackedOversightChannelId, setTrackedOversightChannelId] = useState<string | null>(null);
  // Persisted per-node expand/collapse state matching SidebarAgentsPanel & SidebarTaskList.
  const [nodeExpandedMap, setNodeExpandedMap] = useState<Record<string, boolean>>(
    readPersistedChatNodeExpandedMap,
  );
  const toggleNodeCollapse = (nodeId: string) => {
    setNodeExpandedMap((prev) => {
      const next = { ...prev, [nodeId]: prev[nodeId] === false };
      writePersistedChatNodeExpandedMap(next);
      return next;
    });
  };
  // Tracks activeChannelId so selecting/opening an archived project group auto-expands its owning node & nested "已归档".
  const [trackedActiveChannelId, setTrackedActiveChannelId] = useState<string | null>(null);

  const pickerContainerRef = useRef<HTMLDivElement | null>(null);
  const pickerDialogRef = useRef<HTMLDivElement | null>(null);

  // Debounced global message search across accessible channels when the sidebar search query is non-empty.
  useEffect(() => {
    const trimmed = effectiveSearchQuery.trim();
    if (!trimmed || typeof api.groupChat.searchMessages !== 'function') {
      messageSearchAbortRef.current?.abort();
      messageSearchSeqRef.current += 1;
      setMessageSearchSummary([]);
      setMessageSearchLoading(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      messageSearchAbortRef.current?.abort();
      const controller = new AbortController();
      messageSearchAbortRef.current = controller;
      const seq = ++messageSearchSeqRef.current;
      setMessageSearchLoading(true);
      void api.groupChat
        .searchMessages({ q: trimmed, limit: 20 }, { signal: controller.signal })
        .then(async (response) => {
          if (messageSearchSeqRef.current !== seq || !response.ok) return;
          const raw = (await response.json().catch(() => null)) as
            | (Partial<GroupMessageSearchPayload> & { data?: Partial<GroupMessageSearchPayload> })
            | null;
          if (messageSearchSeqRef.current !== seq || !raw) return;
          const body = raw.data ?? raw;
          const rawSummary = Array.isArray(body.channelSummary) ? body.channelSummary : [];
          setMessageSearchSummary(
            rawSummary.filter(
              (entry): entry is GroupMessageSearchChannelSummary =>
                Boolean(entry && typeof entry.channelId === 'string' && entry.matchCount > 0),
            ),
          );
        })
        .catch(() => {
          if (messageSearchSeqRef.current === seq) {
            setMessageSearchSummary([]);
          }
        })
        .finally(() => {
          if (messageSearchSeqRef.current === seq) {
            setMessageSearchLoading(false);
          }
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [effectiveSearchQuery]);

  useEffect(() => () => messageSearchAbortRef.current?.abort(), []);

  useEffect(() => {
    if (!pickerOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && typeof target.closest === 'function' && target.closest('[data-testid="chat-new-dm-button"]')) {
        return;
      }
      if (pickerDialogRef.current?.contains(event.target as Node)) {
        return;
      }
      if (!pickerContainerRef.current || !pickerContainerRef.current.contains(event.target as Node)) {
        if (onPickerOpenChange) {
          onPickerOpenChange(false);
        } else {
          setInternalPickerOpen(false);
        }
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (onPickerOpenChange) {
          onPickerOpenChange(false);
        } else {
          setInternalPickerOpen(false);
        }
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [onPickerOpenChange, pickerOpen]);

  const normalizedSearch = effectiveSearchQuery.trim();
  const filteredChannels = useMemo(() => {
    if (!normalizedSearch) return channels;
    return channels.filter((channel) => {
      const display = resolveChannelDisplay(channel, agentAvatarIndex);
      const fields: Array<string | null | undefined> = [
        display.title,
        channel.title,
        channel.lastMessagePreview,
      ];
      for (const p of channel.participants) {
        fields.push(p.label, p.taskId, p.nodeName);
        if (p.kind !== 'user') {
          fields.push(resolveParticipantLatestName(p, agentAvatarIndex));
        }
      }
      return matchesAnyFuzzyField(fields, normalizedSearch);
    });
  }, [agentAvatarIndex, channels, normalizedSearch]);

  const { pinnedIds, pinnedSet, togglePin, unpin } = usePinnedDmChannels();
  const { hiddenMap, hideChannel, unhideChannel, unhideChannels } = useHiddenChannels();

  useEffect(() => {
    const staleHiddenIds: string[] = [];
    for (const ch of channels) {
      const entry = hiddenMap[ch.id];
      if (
        entry
        && ch.lastMessageSortKey
        && (!entry.lastMessageSortKey || compareHlc(ch.lastMessageSortKey, entry.lastMessageSortKey) > 0)
      ) {
        staleHiddenIds.push(ch.id);
      }
    }
    if (staleHiddenIds.length > 0) {
      unhideChannels(staleHiddenIds);
    }
  }, [channels, hiddenMap, unhideChannels]);

  const knownUserDisplayNames = useMemo(() => {
    const names = new Set<string>();
    for (const ch of channels) {
      for (const participant of ch.participants) {
        if (participant.kind === 'user' && participant.label?.trim()) {
          names.add(participant.label.trim());
        }
      }
    }
    return names;
  }, [channels]);

  const busyChannelByMember = useMemo(
    () => resolveBusyChannelByMember(channels, members, messagesByChannel),
    [channels, members, messagesByChannel],
  );

  const busyMembersByGroupChannel = useMemo(() => {
    const result = new Map<string, string[]>();
    if (channels.length === 0 || members.length === 0) return result;

    const groupChannelById = new Map<string, GroupChannelSummary>();
    const projectChannels: GroupChannelSummary[] = [];
    for (const ch of channels) {
      const isProject = isProjectGroupChannel(ch);
      if (ch.kind === 'group' || isProject) {
        groupChannelById.set(ch.id, ch);
        if (isProject) {
          projectChannels.push(ch);
        }
      }
    }
    if (groupChannelById.size === 0) return result;

    const resolveMemberBusyDisplayName = (
      member: GroupMemberRecord,
      channel: GroupChannelSummary,
    ): string | null => {
      const isOwner = member.role === 'owner' || member.taskId === COORDINATOR_TASK_ID;
      const memberNode = normalizeAvatarNodeId(member.nodeId);
      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId: memberNode,
          agentId: member.agentId,
          taskId: isOwner ? COORDINATOR_TASK_ID : member.taskId,
          sessionId: member.sessionId,
        },
        agentAvatarIndex,
      );
      if (authMeta?.name?.trim()) {
        return authMeta.name.trim();
      }
      if (isOwner) {
        return formatOwnerDisplayName(member.sessionLabel);
      }
      const matchedParticipant = channel.participants.find((p) => {
        if (p.kind === 'user') return false;
        if (normalizeAvatarNodeId(p.nodeId) !== memberNode) return false;
        const pMeta = p as typeof p & { agentId?: string | null };
        if (member.agentId?.trim() && pMeta.agentId?.trim()) {
          return pMeta.agentId.trim() === member.agentId.trim();
        }
        if (member.sessionId?.trim() && p.sessionId?.trim()) {
          return p.sessionId.trim().toLowerCase() === member.sessionId.trim().toLowerCase();
        }
        return Boolean(member.taskId && p.taskId === member.taskId);
      });
      const resolved =
        matchedParticipant?.label?.trim()
        || member.sessionLabel?.trim()
        || (member.agentId?.trim() ? (member.taskTitle?.trim() || member.taskId) : '');
      if (!resolved) {
        return null;
      }
      return resolved;
    };

    const findFallbackProjectChannel = (member: GroupMemberRecord): GroupChannelSummary | null => {
      const memberNode = normalizeAvatarNodeId(member.nodeId);
      const memberTaskId = member.taskId?.trim() || '';
      const memberSessionId = member.sessionId?.trim().toLowerCase() || '';

      for (const ch of projectChannels) {
        const matchedByParticipant = ch.participants.some((p) => {
          if (p.kind === 'user') return false;
          if (normalizeAvatarNodeId(p.nodeId) !== memberNode) return false;
          if (memberSessionId && p.sessionId?.trim()) {
            return p.sessionId.trim().toLowerCase() === memberSessionId;
          }
          return Boolean(memberTaskId && p.taskId?.trim() === memberTaskId);
        });
        if (matchedByParticipant) return ch;
      }

      if (!memberTaskId) return null;
      for (const ch of projectChannels) {
        const target = resolveProjectChannelTarget(ch);
        if (
          target
          && normalizeAvatarNodeId(target.nodeId) === memberNode
          && target.taskId === memberTaskId
        ) {
          return ch;
        }
      }
      return null;
    };

    const seenMemberKeys = new Set<string>();
    for (const member of members) {
      if (!member.alive || !member.busy) continue;
      if (
        isArchivedAgentTarget(
          {
            nodeId: member.nodeId,
            agentId: member.agentId,
            taskId: member.taskId,
            sessionId: member.sessionId,
            memberId: member.memberId,
          },
          agentAvatarIndex,
        )
      ) {
        continue;
      }
      const memberKey = getMemberBusyKey(member);
      if (seenMemberKeys.has(memberKey)) continue;
      seenMemberKeys.add(memberKey);

      let targetChannel: GroupChannelSummary | null = null;
      const attributedChannelId = busyChannelByMember.get(memberKey);
      if (attributedChannelId) {
        // Strictly respect resolved attribution (if attributed to a DM, do not light up any group).
        targetChannel = groupChannelById.get(attributedChannelId) ?? null;
      } else {
        const isOwner = member.role === 'owner' || member.taskId === COORDINATOR_TASK_ID;
        if (!isOwner) {
          targetChannel = findFallbackProjectChannel(member);
        }
      }

      if (!targetChannel) continue;
      const displayName = resolveMemberBusyDisplayName(member, targetChannel);
      if (!displayName) continue;
      const existing = result.get(targetChannel.id);
      if (existing) {
        if (!existing.includes(displayName)) {
          existing.push(displayName);
        }
      } else {
        result.set(targetChannel.id, [displayName]);
      }
    }

    return result;
  }, [agentAvatarIndex, busyChannelByMember, channels, members]);

  const mainGroupChannel = filteredChannels.find((ch) => ch.id === GROUP_MAIN_CHANNEL_ID) ?? null;
  const sortChannelBucket = useMemo(() => {
    const pinnedIndexById = new Map(pinnedIds.map((id, idx) => [id, idx]));
    const getLastMessageTs = (ch: GroupChannelSummary) => {
      const ts = Date.parse(ch.lastMessageAt || '');
      return Number.isFinite(ts) ? ts : 0;
    };
    const getCreatedTs = (ch: GroupChannelSummary) => {
      const ts = Date.parse(ch.createdAt || '');
      return Number.isFinite(ts) ? ts : 0;
    };
    const compareChannels = (a: GroupChannelSummary, b: GroupChannelSummary) => {
      const msgA = getLastMessageTs(a);
      const msgB = getLastMessageTs(b);
      if (msgA !== msgB) return msgB - msgA;
      const createdA = getCreatedTs(a);
      const createdB = getCreatedTs(b);
      if (createdA !== createdB) return createdB - createdA;
      return a.id.localeCompare(b.id);
    };
    return (rawList: GroupChannelSummary[]) => {
      const pinned: GroupChannelSummary[] = [];
      const unpinned: GroupChannelSummary[] = [];
      for (const ch of rawList) {
        if (pinnedSet.has(ch.id)) pinned.push(ch);
        else unpinned.push(ch);
      }
      pinned.sort((a, b) => {
        const diff = compareChannels(a, b);
        if (diff !== 0) return diff;
        return (pinnedIndexById.get(a.id) ?? 0) - (pinnedIndexById.get(b.id) ?? 0);
      });
      unpinned.sort(compareChannels);
      return [...pinned, ...unpinned];
    };
  }, [pinnedIds, pinnedSet]);

  const selectedChannel = activeChannelId
    ? channels.find((ch) => ch.id === activeChannelId)
    : undefined;
  const activeArchivedChannel =
    selectedChannel && isArchivedProjectChannel(selectedChannel) ? selectedChannel : null;
  const activeArchivedChannelId = activeArchivedChannel?.id ?? null;
  const activeOversightChannelId =
    selectedChannel && isAgentToAgentDmChannel(selectedChannel) ? selectedChannel.id : null;

  if (trackedOversightChannelId !== activeOversightChannelId) {
    setTrackedOversightChannelId(activeOversightChannelId);
    if (activeOversightChannelId) {
      setOversightExpanded(true);
    }
  }

  if (trackedActiveChannelId !== activeArchivedChannelId) {
    setTrackedActiveChannelId(activeArchivedChannelId);
    if (activeArchivedChannel) {
      const ownerNodeId = resolveChannelOwnerNodeId(activeArchivedChannel);
      setArchivedExpandedByNode((prev) => (prev[ownerNodeId] ? prev : { ...prev, [ownerNodeId]: true }));
      if (nodeExpandedMap[ownerNodeId] === false) {
        setNodeExpandedMap((prev) => {
          const next = { ...prev, [ownerNodeId]: true };
          writePersistedChatNodeExpandedMap(next);
          return next;
        });
      }
    }
  }

  const { nodeChannelGroups, oversightDmChannels } = useMemo<{
    nodeChannelGroups: ChatNodeChannelGroup[];
    oversightDmChannels: GroupChannelSummary[];
  }>(() => {
    const hasDraftForChannel = (channelId: string): boolean => {
      const entry = effectiveDraftsByChannel?.[channelId];
      if (!entry) return false;
      return Boolean(
        entry.text.trim()
        || entry.pendingImages.length > 0
        || entry.mentions.length > 0,
      );
    };

    const activeMixedChannels = filteredChannels.filter((ch) => {
      if (ch.id === GROUP_MAIN_CHANNEL_ID || isArchivedProjectChannel(ch)) {
        return false;
      }
      if (!normalizedSearch && isChannelHidden(ch, hiddenMap)) {
        return false;
      }
      if (!isProjectGroupChannel(ch)) {
        if (
          isEmptyUnreadDmChannel(ch)
          && ch.id !== activeChannelId
          && !hasDraftForChannel(ch.id)
        ) {
          return false;
        }
        const hasArchivedPeer = ch.participants.some((participant) => {
          if (participant.kind === 'user') return false;
          const pWithMeta = participant as ParticipantWithAgentId;
          return isArchivedAgentTarget(
            {
              nodeId: participant.nodeId,
              agentId: pWithMeta.agentId,
              taskId: participant.taskId,
              sessionId: participant.sessionId,
              key: participant.key,
            },
            agentAvatarIndex,
          );
        });
        if (hasArchivedPeer) return false;
      }
      return true;
    });

    const archivedProjectChannels = filteredChannels.filter(
      (ch) =>
        ch.id !== GROUP_MAIN_CHANNEL_ID
        && isArchivedProjectChannel(ch)
        && (ch.id === activeChannelId || Boolean(normalizedSearch) || !isChannelHidden(ch, hiddenMap)),
    );

    const projectChannelsByNode = new Map<string, GroupChannelSummary[]>();
    const dmChannelsByNode = new Map<string, GroupChannelSummary[]>();
    const rawOversightDms: GroupChannelSummary[] = [];
    const archivedByNode = new Map<string, GroupChannelSummary[]>();
    const nodeNameHintById = new Map<string, string>();
    const recordNodeNameHint = (ownerNodeId: string, ch: GroupChannelSummary) => {
      if (nodeNameHintById.has(ownerNodeId)) return;
      const matchingParticipant = ch.participants.find(
        (p) => p.kind !== 'user' && normalizePeerId(p.nodeId, selfPeerId) === ownerNodeId && p.nodeName?.trim(),
      );
      if (matchingParticipant?.nodeName?.trim()) {
        nodeNameHintById.set(ownerNodeId, matchingParticipant.nodeName.trim());
      }
    };

    for (const ch of activeMixedChannels) {
      if (isAgentToAgentDmChannel(ch)) {
        rawOversightDms.push(ch);
        continue;
      }
      const ownerNodeId = resolveChannelOwnerNodeId(ch);
      const targetMap = isProjectGroupChannel(ch) ? projectChannelsByNode : dmChannelsByNode;
      const bucket = targetMap.get(ownerNodeId);
      if (bucket) bucket.push(ch);
      else targetMap.set(ownerNodeId, [ch]);
      recordNodeNameHint(ownerNodeId, ch);
    }

    for (const ch of archivedProjectChannels) {
      const ownerNodeId = resolveChannelOwnerNodeId(ch);
      const bucket = archivedByNode.get(ownerNodeId);
      if (bucket) bucket.push(ch);
      else archivedByNode.set(ownerNodeId, [ch]);
      recordNodeNameHint(ownerNodeId, ch);
    }

    const wbNodeById = new Map(workbenchNodes.map((n) => [normalizePeerId(n.id, selfPeerId), n]));
    const statusNodeById = new Map(effectiveNodes.map((n) => [normalizePeerId(n.nodeId, selfPeerId), n]));

    // Keep ALL paired nodes visible (including offline peers) so users can browse offline mirror history & clear unread.
    const nodeIdSet = new Set<string>();
    for (const n of workbenchNodes) {
      nodeIdSet.add(normalizePeerId(n.id, selfPeerId));
    }
    for (const n of effectiveNodes) {
      nodeIdSet.add(normalizePeerId(n.nodeId, selfPeerId));
    }
    for (const nid of projectChannelsByNode.keys()) {
      nodeIdSet.add(nid);
    }
    for (const nid of dmChannelsByNode.keys()) {
      nodeIdSet.add(nid);
    }
    for (const nid of archivedByNode.keys()) {
      nodeIdSet.add(nid);
    }

    const groups: ChatNodeChannelGroup[] = Array.from(nodeIdSet).map((nodeId) => {
      const isRemote = isRemoteNode(nodeId, selfPeerId);
      const isOffline = isRemoteNodeOffline(nodeId, offlineRemoteNodeIds);
      const wbNode = wbNodeById.get(nodeId);
      const statusNode = statusNodeById.get(nodeId);
      const wbLabel = wbNode?.displayName?.trim() || wbNode?.name?.trim() || '';
      const statusLabel = statusNode?.nodeName?.trim() || '';
      const hintLabel = nodeNameHintById.get(nodeId) || '';
      const label =
        (wbLabel && wbLabel !== '本机' ? wbLabel : '')
        || statusLabel
        || hintLabel
        || wbLabel
        || (isRemote ? nodeId : '本机');
      const platform = wbNode?.platform ?? statusNode?.platform;
      const inferredBadge = platform
        ? formatPlatformBadge(platform, isRemote)
        : resolveNodeMachineBadge(nodeId, label, effectiveNodes);
      // Avoid double truncation like `FRIDAY-N… friday-no…` when no OS platform is known.
      const isKnownOsBadge = inferredBadge === 'MAC' || inferredBadge === 'WIN' || inferredBadge === 'LINUX';
      const platformBadge = isKnownOsBadge
        ? inferredBadge
        : formatPlatformBadge(platform, isRemote);
      const sortedProjects = sortChannelBucket(projectChannelsByNode.get(nodeId) ?? []);
      const sortedDms = sortChannelBucket(dmChannelsByNode.get(nodeId) ?? []);
      const sortedArchived = sortChannelBucket(archivedByNode.get(nodeId) ?? []);
      const unreadCount =
        sortedProjects.reduce((sum, ch) => sum + Math.max(0, ch.unreadCount || 0), 0)
        + sortedDms.reduce((sum, ch) => sum + Math.max(0, ch.unreadCount || 0), 0);
      return {
        nodeId,
        label,
        isRemote,
        isOffline,
        platformBadge,
        projectChannels: sortedProjects,
        dmChannels: sortedDms,
        archivedChannels: sortedArchived,
        totalActiveCount: sortedProjects.length + sortedDms.length,
        unreadCount,
      };
    });

    groups.sort((a, b) => {
      if (a.isRemote !== b.isRemote) return a.isRemote ? 1 : -1;
      if (a.isOffline !== b.isOffline) return a.isOffline ? 1 : -1;
      return a.label.localeCompare(b.label, 'zh-CN');
    });

    const filteredGroups = normalizedSearch
      ? groups.filter((group) => group.totalActiveCount > 0 || group.archivedChannels.length > 0)
      : groups;

    return {
      nodeChannelGroups: filteredGroups,
      oversightDmChannels: sortChannelBucket(rawOversightDms),
    };
  }, [
    activeChannelId,
    agentAvatarIndex,
    effectiveDraftsByChannel,
    effectiveNodes,
    filteredChannels,
    hiddenMap,
    normalizedSearch,
    offlineRemoteNodeIds,
    selfPeerId,
    sortChannelBucket,
    workbenchNodes,
  ]);

  const dmCandidates = useMemo(() => {
    // Only allow coordinator fallbacks from `unassignedTasks`; never mix empty agentless projects into the DM picker.
    const coordinatorOnlyUnassigned = unassignedTasks.filter(
      (task) => task.role === 'owner' || task.taskId === COORDINATOR_TASK_ID,
    );
    return groupSessionMembersByTask(members, coordinatorOnlyUnassigned, agentAvatarIndex).dmCandidates.filter(
      (candidate) =>
        !isRemoteNodeOffline(candidate.nodeId, offlineRemoteNodeIds)
        && (!candidate.isUnassignedTask || candidate.isOwner || Boolean(candidate.agentId)),
    );
  }, [agentAvatarIndex, members, offlineRemoteNodeIds, unassignedTasks]);
  const filteredCandidates = useMemo(() => {
    const q = pickerQuery.trim();
    if (!q) return dmCandidates;
    return dmCandidates.filter((item) =>
      matchesAnyFuzzyField(
        [
          item.displayName,
          item.agentRole,
          item.taskTitle,
          item.taskId,
          item.agentId,
          item.nodeName,
          resolveNodeMachineBadge(item.nodeId, item.nodeName, effectiveNodes),
        ],
        q,
      ),
    );
  }, [dmCandidates, effectiveNodes, pickerQuery]);

  const handlePickDmCandidate = async (candidate: SessionMemberItem) => {
    if (startingKey) return;
    setStartingKey(candidate.key);
    try {
      const dmTarget = !candidate.sessionId && candidate.agentId
        ? {
            toMemberId: `agent:${candidate.nodeId}:${candidate.agentId}`,
            toTaskId: candidate.taskId,
            toNodeId: candidate.nodeId,
          }
        : {
            ...(candidate.memberId ? { toMemberId: candidate.memberId } : {}),
            toTaskId: candidate.taskId,
            toNodeId: candidate.nodeId,
            ...(candidate.sessionId ? { toSessionId: candidate.sessionId } : {}),
          };
      await onStartDm(dmTarget);
      setPickerOpen(false);
      setPickerQuery('');
    } finally {
      setStartingKey(null);
    }
  };

  const handleHideChannelRow = useCallback(
    (channel: GroupChannelSummary) => {
      if (groupChatContext?.setChannelHidden) {
        void groupChatContext.setChannelHidden(channel.id, true);
      } else {
        hideChannel(channel.id, channel.lastMessageSortKey ?? null);
      }
      if (pinnedSet.has(channel.id)) {
        unpin(channel.id);
      }
      if (activeChannelId && channel.id === activeChannelId) {
        onSelectChannel(GROUP_MAIN_CHANNEL_ID);
      }
    },
    [activeChannelId, groupChatContext, hideChannel, onSelectChannel, pinnedSet, unpin],
  );

  const handleMarkChannelRead = useCallback(
    async (channel: GroupChannelSummary) => {
      const lastReadSortKey = channel.lastMessageSortKey ?? undefined;
      if (groupChatContext?.markRead) {
        await groupChatContext.markRead(lastReadSortKey, channel.id);
        return;
      }
      if (api.groupChat?.markRead) {
        await api.groupChat.markRead({ channelId: channel.id, lastReadSortKey });
      }
    },
    [groupChatContext],
  );

  const handleOpenProjectDetailFromChannel = useCallback(
    (channel: GroupChannelSummary) => {
      const target = resolveProjectChannelTarget(channel);
      if (!target) return;
      const nodeId = normalizePeerId(target.nodeId, selfPeerId);
      tasksCtx?.setFocusedTask?.(target.taskId, nodeId);
      setProjectDetailTarget({ taskId: target.taskId, nodeId });
    },
    [selfPeerId, tasksCtx],
  );

  const handleOpenProjectDirectoryFromChannel = useCallback(
    (channel: GroupChannelSummary) => {
      const target = resolveProjectChannelTarget(channel);
      if (!target) return;
      const nodeId = normalizePeerId(target.nodeId, selfPeerId);
      const snapshot = tasksCtx?.snapshotsByNode?.[nodeId] ?? tasksCtx?.getNodeSnapshot?.(nodeId);
      const matchedTask = snapshot?.tasks.find((t) => t.id === target.taskId) ?? null;
      const dirPath = resolveProjectDirectoryPath(target.taskId, matchedTask, snapshot);
      tasksCtx?.setFocusedTask?.(target.taskId, nodeId);
      if (!dirPath) return;
      if (groupChatContext?.requestChatFilesDrawer) {
        groupChatContext.requestChatFilesDrawer({
          channelId: channel.id,
          path: dirPath,
          label: '项目目录',
          nodeId,
          mode: 'project',
        });
        return;
      }
      if (tasksCtx?.openRepoDrawer) {
        const display = resolveChannelDisplay(channel, agentAvatarIndex);
        tasksCtx.openRepoDrawer({
          name: matchedTask?.title?.trim() || display.title,
          path: dirPath,
          ...(isRemoteNode(nodeId, selfPeerId) ? { nodeId } : {}),
        });
      }
    },
    [agentAvatarIndex, groupChatContext, selfPeerId, tasksCtx],
  );

  const handleRestoreProjectFromChannel = useCallback(
    (channel: GroupChannelSummary) => {
      const target = resolveProjectChannelTarget(channel);
      if (!target) return;
      const display = resolveChannelDisplay(channel, agentAvatarIndex);
      const nodeId = normalizePeerId(target.nodeId, selfPeerId);
      setPendingConfirmAction({
        kind: 'restore-project',
        title: '取消归档',
        headline: `确认取消归档项目「${display.title}」？`,
        description: '取消归档后该项目将重新回到活跃项目与项目群列表。',
        confirmLabel: '确认恢复',
        danger: false,
        onConfirm: async () => {
          if (tasksCtx?.updateTask) {
            await tasksCtx.updateTask(target.taskId, { status: 'in_progress' }, nodeId);
          } else if (api.tasks?.update) {
            await api.tasks.update(target.taskId, { status: 'in_progress' }, nodeId);
          }
          await Promise.allSettled([
            tasksCtx?.refreshTasks?.(nodeId) ?? Promise.resolve(),
            groupChatContext?.refreshChannels?.() ?? Promise.resolve(),
          ]);
        },
      });
    },
    [agentAvatarIndex, groupChatContext, selfPeerId, tasksCtx],
  );

  const resolveDmPeerDescriptor = useCallback(
    (channel: GroupChannelSummary) => {
      const display = resolveChannelDisplay(channel, agentAvatarIndex);
      const peer =
        display.focusAgent
        ?? display.primaryAgent
        ?? channel.participants.find((participant) => participant.kind !== 'user')
        ?? null;
      const peerMeta = peer as ParticipantWithAgentId | null;
      const nodeId = resolveChannelOwnerNodeId(channel);
      const parsedDmKeys = parseCanonicalDmChannelId(channel.id);
      const parsedDmAgent = parsedDmKeys
        ? parsedDmKeys
            .map((key) => parseCanonicalAgentKey(key))
            .find((parsed) => Boolean(parsed?.agentId))
        : null;
      const parsedPeerKey = peer?.key ? parseCanonicalAgentKey(peer.key) : null;
      const rawAgentId =
        peerMeta?.agentId?.trim()
        || parsedPeerKey?.agentId?.trim()
        || parsedDmAgent?.agentId?.trim()
        || null;
      const isOwner = Boolean(peer?.kind === 'owner' || peer?.taskId === COORDINATOR_TASK_ID);
      const rawTaskId = isOwner ? COORDINATOR_TASK_ID : (peer?.taskId?.trim() || null);
      const rawSessionId = peer?.sessionId?.trim() || null;
      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId,
          agentId: rawAgentId,
          taskId: rawTaskId,
          sessionId: rawSessionId,
        },
        agentAvatarIndex,
      );
      const matchedAgent = findMatchingAgentRecord(publishedAgents, {
        nodeId,
        agentId: rawAgentId || authMeta?.id,
        sessionId: rawSessionId || authMeta?.sessionId,
        taskId: rawTaskId,
        isOwner,
      });
      const resolvedAgentId = rawAgentId || matchedAgent?.id || authMeta?.id?.trim() || null;
      const resolvedSessionId =
        rawSessionId
        || matchedAgent?.sessionId?.trim()
        || authMeta?.sessionId?.trim()
        || members.find(
          (m) =>
            normalizeAvatarNodeId(m.nodeId) === nodeId
            && ((resolvedAgentId && m.agentId === resolvedAgentId) || (rawTaskId && m.taskId === rawTaskId)),
        )?.sessionId?.trim()
        || null;
      const resolvedTaskId = rawTaskId || matchedAgent?.projects?.[0]?.projectId || authMeta?.primaryProjectId || resolvedAgentId;
      const resolvedProvider = matchedAgent?.provider || authMeta?.provider || null;
      const resolvedLabel =
        matchedAgent?.name?.trim()
        || authMeta?.name?.trim()
        || display.title;
      return {
        nodeId,
        agentId: resolvedAgentId,
        sessionId: resolvedSessionId,
        taskId: resolvedTaskId,
        provider: resolvedProvider,
        label: resolvedLabel,
        matchedAgent,
        launchCwd: matchedAgent?.launchCwd || matchedAgent?.workspaceDir || authMeta?.workspaceDir || undefined,
      };
    },
    [agentAvatarIndex, members, publishedAgents],
  );

  const handleOpenDmTerminal = useCallback(
    (channel: GroupChannelSummary) => {
      const peer = resolveDmPeerDescriptor(channel);
      const snapshot = tasksCtx?.snapshotsByNode?.[peer.nodeId] ?? tasksCtx?.getNodeSnapshot?.(peer.nodeId);
      const matchedTask = peer.taskId ? snapshot?.tasks.find((t) => t.id === peer.taskId) : undefined;
      const preferredRepo = matchedTask?.repos?.[0];
      if (peer.sessionId && peer.taskId && tasksCtx?.workspaceActions?.openTaskSession) {
        tasksCtx.workspaceActions.openTaskSession(
          {
            provider: toSupportedProvider(peer.provider, 'claude'),
            id: peer.sessionId,
            label: peer.label,
          },
          preferredRepo,
          peer.taskId,
          peer.nodeId,
        );
        return;
      }
      if (peer.taskId && tasksCtx?.workspaceActions?.launchTaskTerminal) {
        tasksCtx.workspaceActions.launchTaskTerminal({
          taskId: peer.taskId,
          repoName: preferredRepo,
          provider: toSupportedProvider(peer.provider, 'claude'),
          nodeId: peer.nodeId,
          agentId: peer.agentId ?? undefined,
          cwd: peer.launchCwd,
          label: peer.label,
        });
        return;
      }
      if (peer.taskId) {
        tasksCtx?.setFocusedTask?.(peer.taskId, peer.nodeId);
      }
    },
    [resolveDmPeerDescriptor, tasksCtx],
  );

  const handleViewDmAgentDetail = useCallback(
    async (channel: GroupChannelSummary) => {
      const peer = resolveDmPeerDescriptor(channel);
      if (peer.matchedAgent) {
        setDetailAgent(peer.matchedAgent);
        return;
      }
      if (peer.agentId && api.agents?.get) {
        try {
          const response = await api.agents.get(peer.agentId, peer.nodeId);
          if (response.ok) {
            const payload = await readApiJson<{ agent?: AgentRecord }>(response);
            if (payload.agent) {
              setDetailAgent(payload.agent);
            }
          }
        } catch {
          // Ignore non-fatal fetch failures for deleted/unreachable agents.
        }
      }
    },
    [resolveDmPeerDescriptor],
  );

  const channelContextMenuItems = useMemo<ContextMenuItem[]>(() => {
    const channel = channelContextMenu.state?.data;
    if (!channel) return [];

    const isMainGroup = channel.id === GROUP_MAIN_CHANNEL_ID;
    const isProjectGroup = isProjectGroupChannel(channel);
    const isArchivedProject = isArchivedProjectChannel(channel);
    const isPinned = !isMainGroup && pinnedSet.has(channel.id);
    const hasUnread = (channel.unreadCount ?? 0) > 0;
    const ownerNodeId = resolveChannelOwnerNodeId(channel);
    const isNodeOffline =
      !isMainGroup
      && (
        isRemoteNodeOffline(ownerNodeId, offlineRemoteNodeIds)
        || Boolean(tasksCtx?.snapshotsByNode?.[ownerNodeId]?.isOffline)
        || Boolean(tasksCtx?.getNodeSnapshot?.(ownerNodeId)?.isOffline)
      );

    // 1. Main work group (`group`): keep only high-frequency mark-read action when unread.
    if (isMainGroup) {
      if (!hasUnread) return [];
      return [
        {
          id: 'mark-read',
          label: '标记为已读',
          icon: <CheckCheck className="h-3.5 w-3.5" />,
          onSelect: () => handleMarkChannelRead(channel),
        },
      ];
    }

    // 2. Archived project group
    if (isArchivedProject) {
      return [
        {
          id: 'open-project-detail',
          label: isNodeOffline ? '打开项目详情（离线只读）' : '打开项目详情',
          icon: <Info className="h-3.5 w-3.5" />,
          onSelect: () => handleOpenProjectDetailFromChannel(channel),
        },
        {
          id: 'restore-project',
          label: isNodeOffline ? '取消归档（节点离线）' : '取消归档',
          icon: <ArchiveRestore className="h-3.5 w-3.5" />,
          disabled: isNodeOffline,
          onSelect: () => handleRestoreProjectFromChannel(channel),
        },
        { type: 'separator', id: 'sep-archived-hide' },
        {
          id: 'hide-channel',
          label: '从列表隐藏',
          icon: <EyeOff className="h-3.5 w-3.5" />,
          onSelect: () => handleHideChannelRow(channel),
        },
      ];
    }

    // 3. Active project group (low-frequency badge edit & project archive live in header / project detail / workspace)
    if (isProjectGroup) {
      const items: ContextMenuItem[] = [
        {
          id: 'toggle-pin',
          label: isPinned ? '取消置顶' : '置顶',
          icon: isPinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />,
          onSelect: () => {
            togglePin(channel.id);
          },
        },
      ];
      if (hasUnread) {
        items.push({
          id: 'mark-read',
          label: '标记为已读',
          icon: <CheckCheck className="h-3.5 w-3.5" />,
          onSelect: () => handleMarkChannelRead(channel),
        });
      }
      items.push(
        {
          id: 'open-project-detail',
          label: isNodeOffline ? '打开项目详情（离线只读）' : '打开项目详情',
          icon: <Info className="h-3.5 w-3.5" />,
          onSelect: () => handleOpenProjectDetailFromChannel(channel),
        },
        {
          id: 'open-project-dir',
          label: isNodeOffline ? '打开项目目录（节点离线）' : '打开项目目录',
          icon: <FolderOpen className="h-3.5 w-3.5" />,
          disabled: isNodeOffline,
          onSelect: () => handleOpenProjectDirectoryFromChannel(channel),
        },
        { type: 'separator', id: 'sep-project-hide' },
        {
          id: 'hide-channel',
          label: '从列表隐藏',
          icon: <EyeOff className="h-3.5 w-3.5" />,
          onSelect: () => handleHideChannelRow(channel),
        },
      );
      return items;
    }

    // 4. Direct message (DM): owner 1v1 DM vs oversight agent-to-agent DM
    const isOversightDm = isAgentToAgentDmChannel(channel);
    const items: ContextMenuItem[] = [
      {
        id: 'toggle-pin',
        label: isPinned ? '取消置顶' : '置顶',
        icon: isPinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />,
        onSelect: () => {
          togglePin(channel.id);
        },
      },
    ];
    if (hasUnread && !isOversightDm) {
      items.push({
        id: 'mark-read',
        label: '标记为已读',
        icon: <CheckCheck className="h-3.5 w-3.5" />,
        onSelect: () => handleMarkChannelRead(channel),
      });
    }
    if (!isOversightDm) {
      const peer = resolveDmPeerDescriptor(channel);
      const canInspectOfflineOrOnline = Boolean(peer.matchedAgent || (!isNodeOffline && peer.agentId));
      items.push(
        {
          id: 'open-agent-terminal',
          label: isNodeOffline ? '打开员工终端（节点离线）' : '打开员工终端',
          icon: <Terminal className="h-3.5 w-3.5" />,
          disabled: isNodeOffline,
          onSelect: () => handleOpenDmTerminal(channel),
        },
        {
          id: 'view-agent-detail',
          label: isNodeOffline ? '查看员工详情（离线只读）' : '查看员工详情',
          icon: <UserRound className="h-3.5 w-3.5" />,
          disabled: !canInspectOfflineOrOnline,
          onSelect: () => handleViewDmAgentDetail(channel),
        },
      );
    }
    items.push(
      { type: 'separator', id: 'sep-dm-hide' },
      {
        id: 'hide-channel',
        label: '从列表隐藏',
        icon: <EyeOff className="h-3.5 w-3.5" />,
        onSelect: () => handleHideChannelRow(channel),
      },
    );
    return items;
  }, [
    channelContextMenu.state?.data,
    handleHideChannelRow,
    handleMarkChannelRead,
    handleOpenDmTerminal,
    handleOpenProjectDetailFromChannel,
    handleOpenProjectDirectoryFromChannel,
    handleRestoreProjectFromChannel,
    handleViewDmAgentDetail,
    offlineRemoteNodeIds,
    pinnedSet,
    resolveDmPeerDescriptor,
    tasksCtx,
    togglePin,
  ]);

  const renderChannelItem = (
    channel: GroupChannelSummary,
    options?: { hideNodeBadge?: boolean; isOversight?: boolean },
  ) => {
    const isActive = Boolean(activeChannelId) && channel.id === activeChannelId;
    const isMainGroup = channel.id === GROUP_MAIN_CHANNEL_ID;
    const isOversight = options?.isOversight ?? isAgentToAgentDmChannel(channel);
    const isProjectGroup = isProjectGroupChannel(channel);
    const isArchivedProject = isArchivedProjectChannel(channel);
    const isChannelOwnerOffline =
      !isMainGroup
      && !isOversight
      && (Boolean(channel.ownerOffline)
        || isRemoteNodeOffline(resolveChannelOwnerNodeId(channel), offlineRemoteNodeIds));
    const isGroupRow = channel.kind === 'group' || isProjectGroup;
    const isPinned = !isMainGroup && pinnedSet.has(channel.id);
    const busyMemberNames = isGroupRow ? (busyMembersByGroupChannel.get(channel.id) ?? []) : [];
    const display = resolveChannelDisplay(channel, agentAvatarIndex);
    const timeLabel = formatShortChannelTime(channel.lastMessageAt);
    const projectAgentCount = isProjectGroup
      ? channel.participants.filter((p) => {
          if (p.kind === 'user') return false;
          const pWithMeta = p as ParticipantWithAgentId;
          return !isArchivedAgentTarget(
            {
              nodeId: p.nodeId,
              agentId: pWithMeta.agentId,
              taskId: p.taskId,
              sessionId: p.sessionId,
              key: p.key,
            },
            agentAvatarIndex,
          );
        }).length
      : 0;
    const resolvedLastSender = resolveLastSenderDisplayName(
      channel,
      display,
      agentAvatarIndex,
      messagesByChannel,
      knownUserDisplayNames,
      members,
    );
    const previewMentionContext = {
      members,
      participants: channel.participants,
      agentAvatarIndex,
      nodes: effectiveNodes,
      userDisplayName: Array.from(knownUserDisplayNames)[0] ?? null,
    };
    const formattedLastMessagePreview = channel.lastMessagePreview
      ? stripMarkdownForPreview(formatStructuredMentionPreview(channel.lastMessagePreview, previewMentionContext))
      : null;
    const subtitle = formattedLastMessagePreview
      ? (resolvedLastSender ? `${resolvedLastSender}: ${formattedLastMessagePreview}` : formattedLastMessagePreview)
      : isMainGroup
        ? (onlineMemberCount > 0 ? `${onlineMemberCount} 位在线` : '全员协作总群')
        : isProjectGroup
          ? (projectAgentCount > 0 ? `${projectAgentCount} 位项目成员` : '项目专属群聊')
          : '暂无消息';
    const channelDraft = !isActive ? effectiveDraftsByChannel?.[channel.id] : undefined;
    const trimmedDraftText = channelDraft?.text.trim()
      ? formatStructuredMentionPreview(channelDraft.text.trim(), previewMentionContext)
      : '';
    const hasDraftImages = (channelDraft?.pendingImages.length ?? 0) > 0;
    const hasDraftMentions = (channelDraft?.mentions.length ?? 0) > 0;
    const hasVisibleDraft = !isActive && (trimmedDraftText.length > 0 || hasDraftImages || hasDraftMentions);
    // When edited via Tiptap (`doc` present), `trimmedDraftText` already contains inline `@displayName` tokens.
    const draftMentionPrefix = !channelDraft?.doc && hasDraftMentions
      ? channelDraft!.mentions.map((mention) => `@${mention.displayName}`).join(' ')
      : '';
    const draftSummary = [
      draftMentionPrefix,
      trimmedDraftText || (hasDraftImages ? '[图片]' : ''),
    ]
      .filter(Boolean)
      .join(' ');
    const dmPeer = !isGroupRow ? (display.focusAgent ?? display.primaryAgent) : null;
    const dmPeerNodeId = dmPeer ? normalizeAvatarNodeId(dmPeer.nodeId) : null;
    const dmPeerIsOwner = Boolean(dmPeer && (dmPeer.kind === 'owner' || dmPeer.taskId === COORDINATOR_TASK_ID));
    const dmPeerNodeBadge = dmPeer && dmPeerNodeId
      ? resolveNodeMachineBadge(dmPeerNodeId, dmPeer.nodeName, effectiveNodes)
      : null;
    const showDmPeerNodeBadge = Boolean(
      !options?.hideNodeBadge
      && dmPeerNodeBadge
      && dmPeerNodeId
      && (!isLocalNode(dmPeerNodeId, selfPeerId) || (dmPeerIsOwner && hasMultipleNodes)),
    );
    const sidebarTitle = formatSidebarChannelTitle(display.title, isProjectGroup);

    return (
      <div
        key={channel.id}
        data-pinned={isPinned ? 'true' : 'false'}
        onContextMenu={(event) => channelContextMenu.open(event, channel)}
        className="group/row relative"
      >
        <button
          type="button"
          data-testid={`chat-channel-item-${channel.id}`}
          data-active={isActive ? 'true' : 'false'}
          data-pinned={isPinned ? 'true' : 'false'}
          data-archived={isArchivedProject ? 'true' : 'false'}
          data-owner-offline={isChannelOwnerOffline ? 'true' : 'false'}
          onClick={() => {
            if (channel.hidden && groupChatContext?.setChannelHidden) {
              void groupChatContext.setChannelHidden(channel.id, false);
            } else if (hiddenMap[channel.id]) {
              unhideChannel(channel.id);
            }
            onSelectChannel(channel.id);
          }}
          className={`group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
            isActive
              ? 'bg-primary/15 text-foreground'
              : isArchivedProject || isChannelOwnerOffline
                ? 'text-muted-foreground opacity-80 hover:bg-accent/55 hover:text-foreground/90'
                : isPinned
                  ? 'bg-card/50 text-foreground/90 hover:bg-accent/65'
                  : 'text-foreground/85 hover:bg-accent/65'
          }`}
        >
          <GroupChannelAvatar
            channel={channel}
            members={members}
            agentAvatarIndex={agentAvatarIndex}
            busyChannelByMember={busyChannelByMember}
            groupBusyTooltip={
              !isChannelOwnerOffline && busyMemberNames.length > 0
                ? `${busyMemberNames.join('、')} 正在处理中…`
                : undefined
            }
            size="xl"
            dimmed={isArchivedProject || isChannelOwnerOffline}
          />

          <div className="min-w-0 flex-1">
            <div
              className={`flex items-center justify-between gap-1.5 ${
                !isMainGroup ? 'group-focus-within/row:pr-11 group-hover/row:pr-11' : ''
              }`}
            >
              <span className="flex min-w-0 items-center gap-1 truncate text-[13px] font-medium">
                <span className="truncate" title={display.title}>{sidebarTitle}</span>
                {showDmPeerNodeBadge && (
                  <span
                    data-testid={`chat-channel-node-badge-${channel.id}`}
                    className="font-pixel shrink-0 rounded bg-muted/90 px-1 py-0.5 text-[8px] font-medium leading-none text-muted-foreground"
                  >
                    {dmPeerNodeBadge}
                  </span>
                )}
                {isChannelOwnerOffline && (
                  <span
                    data-testid={`chat-channel-offline-badge-${channel.id}`}
                    className="shrink-0 rounded-[2px] border border-border/80 bg-muted/85 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
                  >
                    离线
                  </span>
                )}
                {isArchivedProject && (
                  <span
                    data-testid={`chat-channel-archived-badge-${channel.id}`}
                    className="shrink-0 rounded-[2px] border border-border/80 bg-muted/85 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
                  >
                    已结项
                  </span>
                )}
                {display.badge && (
                  <span className="shrink-0 rounded bg-muted/90 px-1 py-0.5 text-[9px] font-normal text-muted-foreground">
                    {display.badge}
                  </span>
                )}
                {channel.autoWakePausedAt && (
                  <span
                    data-testid={`chat-channel-paused-badge-${channel.id}`}
                    className="shrink-0 rounded-[2px] border border-amber-500/40 bg-amber-500/15 px-1 py-0.5 text-[9px] font-medium leading-none text-amber-700 dark:text-amber-300"
                  >
                    已暂停
                  </span>
                )}
              </span>
              <span
                className={`flex shrink-0 items-center gap-1 transition-opacity ${
                  !isMainGroup ? 'group-focus-within/row:opacity-0 group-hover/row:opacity-0' : ''
                }`}
              >
                {isPinned && (
                  <PixelPinIcon
                    data-testid={`chat-channel-pinned-indicator-${channel.id}`}
                    aria-hidden="true"
                    className="h-3 w-3 shrink-0 text-primary/70"
                  />
                )}
                {timeLabel && (
                  <span className="font-pixel text-[9px] text-muted-foreground">
                    {timeLabel}
                  </span>
                )}
              </span>
            </div>

            <div className="mt-0.5 flex items-center justify-between gap-1.5">
              <p className="truncate text-[11px] text-muted-foreground">
                {hasVisibleDraft ? (
                  <>
                    <span
                      data-testid={`chat-channel-draft-badge-${channel.id}`}
                      className="mr-1 font-medium text-red-500 dark:text-red-400"
                    >
                      [草稿]
                    </span>
                    <span data-testid={`chat-channel-draft-preview-${channel.id}`}>
                      {draftSummary}
                    </span>
                  </>
                ) : (
                  subtitle
                )}
              </p>
              {!isOversight && channel.unreadCount > 0 && (
                <span
                  data-testid={`chat-channel-unread-${channel.id}`}
                  className="font-pixel inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-sm bg-destructive px-1 text-[8px] font-semibold leading-none tabular-nums text-destructive-foreground"
                >
                  {channel.unreadCount > 99 ? '99+' : channel.unreadCount}
                </span>
              )}
            </div>
          </div>
        </button>

        {!isMainGroup && (
          <div className="absolute right-1.5 top-1.5 flex items-center gap-0.5 rounded-md bg-background/90 px-0.5 opacity-0 shadow-sm transition-all focus-within:opacity-100 group-focus-within/row:opacity-100 group-hover/row:opacity-100">
            <button
              type="button"
              data-testid={`chat-channel-pin-${channel.id}`}
              aria-label={isPinned ? `取消置顶「${display.title}」` : `置顶「${display.title}」`}
              aria-pressed={isPinned}
              title={isPinned ? '取消置顶' : '置顶'}
              onClick={(event) => {
                event.stopPropagation();
                togglePin(channel.id);
              }}
              className={`flex h-5 w-5 items-center justify-center rounded transition-colors ${
                isPinned
                  ? 'text-primary hover:bg-primary/15'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              {isPinned ? <PixelPinOffIcon className="h-3 w-3" /> : <PixelPinIcon className="h-3 w-3" />}
            </button>
            <button
              type="button"
              data-testid={`chat-channel-close-${channel.id}`}
              aria-label={`从列表隐藏「${display.title}」`}
              title="从列表隐藏"
              onClick={(event) => {
                event.stopPropagation();
                handleHideChannelRow(channel);
              }}
              className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
            >
              <PixelCloseIcon className="h-3 w-3" />
            </button>
          </div>
        )}
      </div>
    );
  };

  const dmPickerDialogNode = pickerOpen ? (
    <div className="fixed inset-0 z-[9899] flex items-start justify-center bg-black/25 px-3 pt-[11vh] backdrop-blur-[1px]">
      <div
        ref={pickerDialogRef}
        data-testid="chat-new-dm-popover"
        role="dialog"
        aria-modal="true"
        aria-label="选择成员发起单聊"
        className="w-[400px] max-w-[92vw] overflow-hidden rounded-xl border border-border/80 bg-popover shadow-2xl backdrop-blur-md"
      >
      <div className="border-b border-border/60 p-2">
        <div className="mb-1.5 flex items-center justify-between px-1">
          <span className="text-[11px] font-semibold text-foreground">
            {filteredCandidates.length > 0 ? `发起单聊 · ${filteredCandidates.length} 人` : '发起单聊'}
          </span>
          <button
            type="button"
            aria-label="关闭单聊选择"
            onClick={() => setPickerOpen(false)}
            className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <PixelCloseIcon className="h-3 w-3" />
          </button>
        </div>
        <input
          type="text"
          autoFocus
          aria-label="筛选单聊成员"
          value={pickerQuery}
          onChange={(event) => setPickerQuery(event.target.value)}
          placeholder="筛选人名、职能、项目或节点..."
          className="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-primary/50 focus:outline-none"
        />
      </div>

      <div className="friday-chat-channel-scroll max-h-80 space-y-0.5 overflow-y-auto overflow-x-hidden p-1.5 [scrollbar-gutter:stable]">
        {filteredCandidates.length === 0 ? (
          <div className="px-2 py-4 text-center text-[11px] text-muted-foreground">
            暂无可发起单聊的成员
          </div>
        ) : (
          filteredCandidates.map((candidate) => {
            const statusLabel = getTaskStatusLabel(candidate.status);
            const candidateAuthMeta = lookupAuthoritativeAgentMeta(
              {
                nodeId: candidate.nodeId,
                agentId: candidate.agentId,
                taskId: candidate.isOwner ? COORDINATOR_TASK_ID : candidate.taskId,
                sessionId: candidate.sessionId,
              },
              agentAvatarIndex,
            );
            const labelText =
              candidateAuthMeta?.name?.trim()
              || (candidate.isOwner
                ? formatOwnerDisplayName(candidate.displayName)
                : candidate.displayName);
            const roleOrProject = candidate.isOwner
              ? null
              : (candidate.agentRole?.trim() || (labelText !== candidate.taskTitle ? candidate.taskTitle : null));
            const subtitle = [roleOrProject, candidate.nodeName, statusLabel].filter(Boolean).join(' · ');
            const candidateNodeBadge = resolveNodeMachineBadge(
              candidate.nodeId,
              candidate.nodeName,
              effectiveNodes,
            );
            const showCandidateNodeBadge = Boolean(
              candidateNodeBadge
              && (!isLocalNode(candidate.nodeId, selfPeerId) || hasMultipleNodes),
            );
            const testIdSuffix =
              candidate.sessionId
              || (candidate.agentId && candidate.agentId !== candidate.taskId ? candidate.agentId : 'task');
            const candidateAvatarId = (() => {
              const authoritative = lookupAuthoritativeAvatarPokemonId(
                {
                  nodeId: candidate.nodeId,
                  agentId: candidate.agentId,
                  taskId: candidate.taskId,
                  sessionId: candidate.sessionId,
                },
                agentAvatarIndex,
              );
              if (authoritative !== null) return authoritative;
              const candNode = normalizeAvatarNodeId(candidate.nodeId);
              const matched = members.find(
                (m) =>
                  normalizeAvatarNodeId(m.nodeId) === candNode
                  && m.taskId === candidate.taskId
                  && (!candidate.sessionId || m.sessionId === candidate.sessionId),
              );
              return readAvatarPokemonId(matched as (GroupMemberRecord & { avatarPokemonId?: number | null }) | undefined);
            })();
            const candidateResolvedPokemon =
              getPokemonAvatarById(candidateAvatarId)
              ?? getPokemonAvatarForTask(candidate.taskId, candidate.nodeId, labelText, candidate.sessionId);
            const candidateEasterEggTitle = getPokemonEasterEggTitle(candidateResolvedPokemon.id);
            return (
              <button
                key={candidate.key}
                type="button"
                data-testid={`chat-dm-candidate-${candidate.nodeId}-${candidate.taskId}-${testIdSuffix}`}
                data-candidate-status={candidate.status}
                title={[labelText, candidateEasterEggTitle, roleOrProject, candidate.nodeName, statusLabel].filter(Boolean).join(' · ')}
                disabled={startingKey === candidate.key}
                onClick={() => void handlePickDmCandidate(candidate)}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent/75 disabled:opacity-50"
              >
                <PokemonAvatar
                  taskId={candidate.taskId}
                  nodeId={candidate.nodeId}
                  sessionId={candidate.sessionId}
                  avatarPokemonId={candidateAvatarId}
                  label={labelText}
                  size="sm"
                  status={candidate.status}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1">
                    <span className="truncate text-xs font-medium text-foreground">
                      {labelText}
                    </span>
                    {candidateEasterEggTitle && (
                      <span
                        data-testid={`chat-dm-candidate-easter-egg-${candidate.key}`}
                        className="shrink-0 rounded-sm border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300"
                      >
                        {candidateEasterEggTitle}
                      </span>
                    )}
                    {showCandidateNodeBadge && (
                      <span
                        data-testid={`chat-dm-candidate-node-badge-${candidate.key}`}
                        className="font-pixel shrink-0 rounded bg-muted px-1 py-0.5 text-[8px] font-medium leading-none text-muted-foreground"
                      >
                        {candidateNodeBadge}
                      </span>
                    )}
                  </div>
                  <div className="truncate text-[10px] text-muted-foreground">
                    {subtitle}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
      </div>
    </div>
  ) : null;

  const dmPickerPopover = dmPickerDialogNode
    ? (typeof document !== 'undefined' && document.body
        ? createPortal(dmPickerDialogNode, document.body)
        : dmPickerDialogNode)
    : null;

  return (
    <aside
      data-testid="group-chat-channel-sidebar"
      data-embedded={embedded ? 'true' : 'false'}
      aria-label="聊天会话列表"
      className={
        embedded
          ? 'relative flex h-full w-full flex-col bg-transparent'
          : 'relative flex h-full w-[244px] shrink-0 flex-col border-r border-border/60 bg-card/65'
      }
    >
      {hideSearchBar && hideInlineNewDmButton && (
        <div ref={pickerContainerRef} className="relative z-30">
          {dmPickerPopover}
        </div>
      )}
      {!hideSearchBar && (
        <div className="relative flex items-center gap-1.5 px-3 py-2.5" ref={pickerContainerRef}>
          <div className="relative flex-1">
            <PixelSearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/75" />
            <input
              type="text"
              aria-label="搜索会话"
              value={effectiveSearchQuery}
              onChange={(event) => setInternalSearchQuery(event.target.value)}
              placeholder="搜索会话或成员"
              className="h-8 w-full rounded-lg border border-border/60 bg-background/80 pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-primary/50 focus:outline-none"
            />
            {effectiveSearchQuery && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setInternalSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <PixelCloseIcon className="h-3 w-3" />
              </button>
            )}
          </div>

          <button
            type="button"
            data-testid="chat-new-dm-button"
            aria-label="发起单聊"
            aria-expanded={pickerOpen}
            title="发起单聊"
            onClick={() => setPickerOpen((prev) => !prev)}
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition-colors ${
              pickerOpen
                ? 'border-primary/50 bg-primary/15 text-primary'
                : 'border-border/60 bg-background/80 text-muted-foreground hover:border-primary/40 hover:text-foreground'
            }`}
          >
            <MessageSquarePlus className="h-4 w-4" />
          </button>

          {dmPickerPopover}
        </div>
      )}

      <div
        data-testid="chat-channel-list-scroll"
        className={`friday-chat-channel-scroll min-h-0 flex-1 space-y-2 overflow-y-auto overflow-x-hidden pb-3 pl-2 pr-1.5 [scrollbar-gutter:stable] ${hideSearchBar ? 'pt-2' : ''}`}
      >
        {mainGroupChannel && (
          <div className="pb-0.5">
            {renderChannelItem(mainGroupChannel)}
          </div>
        )}

        {hideSearchBar && !hideInlineNewDmButton && (
          <div
            ref={pickerContainerRef}
            className="relative flex items-center justify-end px-1"
          >
            <button
              type="button"
              data-testid="chat-new-dm-button"
              aria-label="发起单聊"
              aria-expanded={pickerOpen}
              title="发起单聊"
              onClick={() => setPickerOpen((prev) => !prev)}
              className={`inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition-colors ${
                pickerOpen
                  ? 'bg-primary/15 text-primary'
                  : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground'
              }`}
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>发起单聊</span>
            </button>
            {dmPickerPopover}
          </div>
        )}

        {normalizedSearch && (mainGroupChannel || nodeChannelGroups.length > 0 || oversightDmChannels.length > 0) && (
          <div
            data-testid="sidebar-search-channels-section"
            className="px-1.5 pt-0.5 text-[10px] font-semibold text-muted-foreground"
          >
            群聊与联系人
          </div>
        )}

        {normalizedSearch
        && !mainGroupChannel
        && nodeChannelGroups.length === 0
        && oversightDmChannels.length === 0
        && !messageSearchLoading
        && messageSearchSummary.length === 0 ? (
          <div className="flex flex-col items-center gap-1.5 px-2.5 py-6 text-center text-[11px] leading-relaxed text-muted-foreground/75">
            <PixelDinoMark className="h-7 w-auto text-muted-foreground/30" />
            <span>没有匹配的会话</span>
          </div>
        ) : (
          <div className="space-y-2.5">
            {nodeChannelGroups.map((group) => {
              const isExpanded = Boolean(normalizedSearch) || nodeExpandedMap[group.nodeId] !== false;
              const isNodeArchivedOpen =
                Boolean(archivedExpandedByNode[group.nodeId])
                || (Boolean(normalizedSearch) && group.archivedChannels.length > 0);
              return (
                <section
                  key={group.nodeId}
                  data-testid={`chat-node-group-${group.nodeId}`}
                  className="space-y-1"
                >
                  <button
                    type="button"
                    data-testid={`chat-node-toggle-${group.nodeId}`}
                    aria-expanded={isExpanded}
                    onClick={() => toggleNodeCollapse(group.nodeId)}
                    className="flex w-full items-center justify-between gap-1.5 rounded-md bg-muted/45 px-1.5 py-1 text-left transition-colors hover:bg-accent/60"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {isExpanded ? (
                        <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                      )}
                      <span
                        data-testid={`chat-node-platform-badge-${group.nodeId}`}
                        className={`font-pixel shrink-0 rounded-[2px] border px-1 py-0.5 text-[8px] leading-none ${
                          group.isOffline
                            ? 'border-border/75 bg-muted/75 text-muted-foreground'
                            : group.isRemote
                              ? 'bg-amber-500/12 border-amber-500/45 text-amber-600 dark:text-amber-300'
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
                        {group.label}
                      </span>
                      {group.isOffline && (
                        <span
                          data-testid={`chat-node-offline-badge-${group.nodeId}`}
                          className="shrink-0 rounded-[2px] border border-border/75 bg-muted/75 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
                        >
                          离线
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {!isExpanded && group.unreadCount > 0 && (
                        <span
                          data-testid={`chat-node-unread-${group.nodeId}`}
                          className="font-pixel inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-sm bg-destructive px-1 text-[8px] font-semibold tabular-nums leading-none text-destructive-foreground"
                        >
                          {group.unreadCount > 99 ? '99+' : group.unreadCount}
                        </span>
                      )}
                      <span className="font-pixel shrink-0 text-[9px] tabular-nums text-muted-foreground/75">
                        {group.totalActiveCount}
                      </span>
                    </div>
                  </button>

                  {isExpanded && (
                    group.totalActiveCount === 0 && group.archivedChannels.length === 0 ? (
                      <p className="px-2 py-1.5 text-[11px] text-muted-foreground/70">暂无会话</p>
                    ) : (
                      <div className="space-y-0.5">
                        {group.projectChannels.length > 0 && (
                          <div
                            data-testid={`chat-node-projects-section-${group.nodeId}`}
                            className="space-y-0.5"
                          >
                            {group.projectChannels.map((channel) =>
                              renderChannelItem(channel, { hideNodeBadge: true }),
                            )}
                          </div>
                        )}
                        {group.dmChannels.length > 0 && (
                          <div
                            data-testid={`chat-node-dms-section-${group.nodeId}`}
                            className={
                              group.projectChannels.length > 0
                                ? 'mt-1.5 space-y-0.5 border-t border-border/40 pt-1.5'
                                : 'space-y-0.5'
                            }
                          >
                            <div
                              data-testid={`chat-node-dms-heading-${group.nodeId}`}
                              className="flex items-center justify-between px-1.5 pb-0.5 text-[10px] font-medium text-muted-foreground/75"
                            >
                              <span className="font-pixel-zh">我的私聊</span>
                              <span className="font-pixel text-[8px] tabular-nums opacity-75">
                                {group.dmChannels.length}
                              </span>
                            </div>
                            {group.dmChannels.map((channel) =>
                              renderChannelItem(channel, { hideNodeBadge: true }),
                            )}
                          </div>
                        )}
                        {group.archivedChannels.length > 0 && (
                          <div
                            data-testid={`chat-node-archived-section-${group.nodeId}`}
                            className="mt-1 border-t border-border/40 pt-1"
                          >
                            <button
                              type="button"
                              data-testid={`chat-node-archived-toggle-${group.nodeId}`}
                              aria-expanded={isNodeArchivedOpen}
                              onClick={() => toggleNodeArchivedCollapse(group.nodeId)}
                              className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                            >
                              {isNodeArchivedOpen ? (
                                <ChevronDown className="h-3 w-3 shrink-0" />
                              ) : (
                                <ChevronRight className="h-3 w-3 shrink-0" />
                              )}
                              <span className="truncate">
                                已归档 ({group.archivedChannels.length})
                              </span>
                            </button>
                            {isNodeArchivedOpen && (
                              <div className="mt-0.5 space-y-0.5">
                                {group.archivedChannels.map((channel) =>
                                  renderChannelItem(channel, { hideNodeBadge: true }),
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  )}
                </section>
              );
            })}
            {oversightDmChannels.length > 0 && (() => {
              const isOversightOpen =
                oversightExpanded || (Boolean(normalizedSearch) && oversightDmChannels.length > 0);
              const pausedCount = oversightDmChannels.filter((ch) => Boolean(ch.autoWakePausedAt)).length;
              return (
                <section
                  data-testid="chat-oversight-section"
                  className="space-y-1 border-t border-border/50 pt-2"
                >
                  <button
                    type="button"
                    data-testid="chat-oversight-toggle"
                    aria-expanded={isOversightOpen}
                    onClick={() => setOversightExpanded((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-1.5 rounded-md bg-muted/35 px-1.5 py-1 text-left transition-colors hover:bg-accent/55"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {isOversightOpen ? (
                        <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                      )}
                      <Eye className="h-3 w-3 shrink-0 text-muted-foreground/85" />
                      <span className="truncate text-[11px] font-semibold text-muted-foreground">
                        员工协作（旁观）
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {pausedCount > 0 && (
                        <span
                          data-testid="chat-oversight-paused-indicator"
                          className="shrink-0 rounded-[2px] border border-amber-500/40 bg-amber-500/15 px-1 py-0.5 text-[9px] font-medium leading-none text-amber-700 dark:text-amber-300"
                        >
                          已暂停 {pausedCount}
                        </span>
                      )}
                      <span className="font-pixel shrink-0 text-[9px] tabular-nums text-muted-foreground/75">
                        {oversightDmChannels.length}
                      </span>
                    </div>
                  </button>

                  {isOversightOpen && (
                    <div
                      data-testid="chat-oversight-list"
                      className="space-y-0.5"
                    >
                      {oversightDmChannels.map((channel) =>
                        renderChannelItem(channel, { hideNodeBadge: true, isOversight: true }),
                      )}
                    </div>
                  )}
                </section>
              );
            })()}
          </div>
        )}

        {normalizedSearch && (messageSearchLoading || messageSearchSummary.length > 0) && (
          <section
            data-testid="sidebar-search-messages-section"
            className="mt-2 space-y-1 border-t border-border/50 pt-2"
          >
            <div className="flex items-center justify-between px-1.5 text-[10px] font-semibold text-muted-foreground">
              <span>聊天记录</span>
              {messageSearchLoading && (
                <span className="text-[9px] font-normal text-muted-foreground/75">搜索中…</span>
              )}
            </div>
            <div className="space-y-0.5">
              {messageSearchSummary.map((entry) => {
                const matchedChannel = channels.find((ch) => ch.id === entry.channelId) ?? null;
                const display = matchedChannel
                  ? resolveChannelDisplay(matchedChannel, agentAvatarIndex)
                  : null;
                const title = matchedChannel
                  ? formatSidebarChannelTitle(display?.title || matchedChannel.title, isProjectGroupChannel(matchedChannel))
                  : entry.channelId;
                const preview = entry.latestPreview?.trim() || entry.latestMessage?.content?.trim() || '';
                return (
                  <button
                    key={entry.channelId}
                    type="button"
                    data-testid={`sidebar-search-channel-hit-${entry.channelId}`}
                    onClick={() => {
                      if (groupChatContext?.requestChatMessageSearch) {
                        groupChatContext.requestChatMessageSearch({
                          channelId: entry.channelId,
                          initialQuery: effectiveSearchQuery.trim(),
                        });
                      }
                      onSelectChannel(entry.channelId);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent/70"
                  >
                    {matchedChannel ? (
                      <GroupChannelAvatar
                        channel={matchedChannel}
                        members={members}
                        agentAvatarIndex={agentAvatarIndex}
                        size="sm"
                      />
                    ) : (
                      <PixelSearchIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate text-xs font-medium text-foreground">{title}</span>
                        <span className="shrink-0 rounded bg-primary/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-primary">
                          {entry.matchCount} 条
                        </span>
                      </div>
                      {preview && (
                        <p className="truncate text-[10px] text-muted-foreground">{preview}</p>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </div>

      <AppContextMenu
        anchor={channelContextMenu.state?.anchor ?? null}
        items={channelContextMenuItems}
        onClose={channelContextMenu.close}
        ariaLabel="频道操作菜单"
        testId="chat-channel-context-menu"
      />

      <ChatProjectDetailDrawerHost
        target={projectDetailTarget}
        onClose={() => setProjectDetailTarget(null)}
        onSelectTarget={setProjectDetailTarget}
        onMutated={() => {
          void groupChatContext?.refreshChannels?.();
          void groupChatContext?.refreshMembers?.();
        }}
      />

      <ChatAgentDetailDrawerHost
        agent={detailAgent}
        onClose={() => setDetailAgent(null)}
        onEditAgent={(agent) => {
          setDetailAgent(null);
          setEditingAgent(agent);
        }}
      />

      <ChatAgentEditModalHost
        agent={editingAgent}
        onClose={() => setEditingAgent(null)}
        onMutated={() => {
          void groupChatContext?.refreshChannels?.();
          void groupChatContext?.refreshMembers?.();
        }}
      />

      <ChatConfirmActionModal
        action={pendingConfirmAction}
        onClose={() => setPendingConfirmAction(null)}
      />
    </aside>
  );
});

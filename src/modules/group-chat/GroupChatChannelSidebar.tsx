import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArchiveRestore,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  EyeOff,
  Info,
  MessageSquarePlus,
  Pin,
  PinOff,
} from 'lucide-react';

import { compareHlc } from '@shared/sync-contract';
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
  ChatConfirmActionModal,
  dispatchOpenWorkbenchDetail,
  type ChatConfirmActionSpec,
} from '@/modules/group-chat/ChatContextActionModals';
import {
  captureComposerFocusSnapshot,
  type ComposerFocusSnapshot,
} from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import { useTasksSafe } from '@/modules/group-chat/useTasksSafe';
import {
  GroupChannelAvatar,
  PokemonAvatar,
  readAvatarPokemonId,
} from '@/modules/group-chat/GroupChatAvatar';
import '@/modules/group-chat/groupChatMarkdown.css';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import {
  AppContextMenu,
  Dialog,
  DialogContent,
  PixelCloseIcon,
  PixelPinIcon,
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
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear()
    && date.getMonth() === yesterday.getMonth()
    && date.getDate() === yesterday.getDate()
  ) {
    return '昨天';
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

/** Left column of the 3-column desktop IM workspace: channel search, + DM launcher, groups and transparent DM list. */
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
  const { nodes: workbenchNodes, selfPeerId } = useNodes();
  const channelContextMenu = useContextMenu<GroupChannelSummary>();
  const composerFocusBeforeContextMenuRef = useRef<{
    snapshot: ComposerFocusSnapshot | null;
    capturedAt: number;
  } | null>(null);
  const [pickerHighlightedIndex, setPickerHighlightedIndex] = useState(0);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<ChatConfirmActionSpec | null>(null);

  useEffect(() => {
    if (!channelContextMenu.state) {
      composerFocusBeforeContextMenuRef.current = null;
    }
  }, [channelContextMenu.state]);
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
  // Tracks manual expansion of the flat "已归档" section (collapsed by default).
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  // Collapsible "员工协作（旁观）" footer for agent-to-agent DMs (pinned to bottom, collapsed by default).
  const [oversightExpanded, setOversightExpanded] = useState<boolean>(false);
  const [trackedOversightChannelId, setTrackedOversightChannelId] = useState<string | null>(null);
  // Tracks activeChannelId so selecting/opening an archived project group auto-expands "已归档".
  const [trackedActiveChannelId, setTrackedActiveChannelId] = useState<string | null>(null);

  const pickerContainerRef = useRef<HTMLDivElement | null>(null);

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
    if (!pickerOpen) {
      setPickerHighlightedIndex(0);
    }
  }, [pickerOpen]);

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
      setArchivedExpanded(true);
    }
  }

  const remotePlatformTagByNodeId = useMemo(() => {
    const wbNodeById = new Map(workbenchNodes.map((n) => [normalizePeerId(n.id, selfPeerId), n]));
    const statusNodeById = new Map(effectiveNodes.map((n) => [normalizePeerId(n.nodeId, selfPeerId), n]));
    const tags = new Map<string, string>();
    const nodeIds = new Set<string>([...wbNodeById.keys(), ...statusNodeById.keys()]);
    for (const ch of channels) {
      if (ch.id === GROUP_MAIN_CHANNEL_ID) continue;
      nodeIds.add(resolveChannelOwnerNodeId(ch));
    }
    for (const nodeId of nodeIds) {
      if (!isRemoteNode(nodeId, selfPeerId)) continue;
      const wbNode = wbNodeById.get(nodeId);
      const statusNode = statusNodeById.get(nodeId);
      const label = wbNode?.displayName?.trim() || wbNode?.name?.trim() || statusNode?.nodeName?.trim() || nodeId;
      const platform = wbNode?.platform ?? statusNode?.platform;
      const inferred = platform
        ? formatPlatformBadge(platform, true)
        : resolveNodeMachineBadge(nodeId, label, effectiveNodes);
      const isKnownOsBadge = inferred === 'MAC' || inferred === 'WIN' || inferred === 'LINUX';
      tags.set(nodeId, isKnownOsBadge ? inferred : formatPlatformBadge(platform, true));
    }
    return tags;
  }, [channels, effectiveNodes, selfPeerId, workbenchNodes]);

  const { flatActiveChannels, archivedChannels, oversightDmChannels } = useMemo<{
    flatActiveChannels: GroupChannelSummary[];
    archivedChannels: GroupChannelSummary[];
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

    const activeFlat: GroupChannelSummary[] = [];
    const rawOversightDms: GroupChannelSummary[] = [];
    const rawArchived: GroupChannelSummary[] = [];

    for (const ch of filteredChannels) {
      if (isArchivedProjectChannel(ch)) {
        if (ch.id === activeChannelId || Boolean(normalizedSearch) || !isChannelHidden(ch, hiddenMap)) {
          rawArchived.push(ch);
        }
        continue;
      }
      if (!normalizedSearch && isChannelHidden(ch, hiddenMap)) {
        continue;
      }
      if (isAgentToAgentDmChannel(ch)) {
        rawOversightDms.push(ch);
        continue;
      }
      if (ch.id !== GROUP_MAIN_CHANNEL_ID && !isProjectGroupChannel(ch)) {
        if (
          isEmptyUnreadDmChannel(ch)
          && ch.id !== activeChannelId
          && !hasDraftForChannel(ch.id)
        ) {
          continue;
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
        if (hasArchivedPeer) continue;
      }
      activeFlat.push(ch);
    }

    return {
      flatActiveChannels: sortChannelBucket(activeFlat),
      archivedChannels: sortChannelBucket(rawArchived),
      oversightDmChannels: sortChannelBucket(rawOversightDms),
    };
  }, [
    activeChannelId,
    agentAvatarIndex,
    effectiveDraftsByChannel,
    filteredChannels,
    hiddenMap,
    normalizedSearch,
    sortChannelBucket,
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
        const next = flatActiveChannels.find((item) => item.id !== channel.id && !isChannelHidden(item, hiddenMap));
        onSelectChannel(next?.id ?? '');
      }
    },
    [activeChannelId, flatActiveChannels, groupChatContext, hiddenMap, hideChannel, onSelectChannel, pinnedSet, unpin],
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
      const returnChannelId = activeChannelId || channel.id;
      const capturedComposerFocus =
        composerFocusBeforeContextMenuRef.current !== null
          ? composerFocusBeforeContextMenuRef.current.snapshot
          : captureComposerFocusSnapshot(activeChannelId, {
              allowRecentBlur: false,
              requireContent: true,
            });
      composerFocusBeforeContextMenuRef.current = null;
      const restoreComposerFocus =
        capturedComposerFocus
        && (!capturedComposerFocus.channelId || capturedComposerFocus.channelId === returnChannelId)
          ? {
              channelId: returnChannelId,
              anchor: capturedComposerFocus.anchor,
              head: capturedComposerFocus.head,
            }
          : undefined;
      tasksCtx?.setFocusedTask?.(target.taskId, nodeId);
      dispatchOpenWorkbenchDetail({
        kind: 'project',
        id: target.taskId,
        nodeId,
        returnTo: {
          panel: 'chat',
          channelId: returnChannelId,
          ...(restoreComposerFocus ? { restoreComposerFocus } : {}),
        },
      });
    },
    [activeChannelId, selfPeerId, tasksCtx],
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

  // Locked v3.4.2 channel context menus (strictly NO channel/chat delete anywhere):
  // - Main group: 置顶 / 标为已读 (if unread) / 不显示
  // - Active project group: 置顶 / 标为已读 (if unread) / 项目详情 / 不显示
  // - Archived project group: 项目详情 / 取消归档 / 不显示
  // - DM (1v1 & oversight): 置顶 / 标为已读 (if unread & non-oversight) / 不显示
  const channelContextMenuItems = useMemo<ContextMenuItem[]>(() => {
    const channel = channelContextMenu.state?.data;
    if (!channel) return [];

    const isMainGroup = channel.id === GROUP_MAIN_CHANNEL_ID;
    const isProjectGroup = isProjectGroupChannel(channel);
    const isArchivedProject = isArchivedProjectChannel(channel);
    const isPinned = pinnedSet.has(channel.id);
    const hasUnread = (channel.unreadCount ?? 0) > 0;
    const ownerNodeId = resolveChannelOwnerNodeId(channel);
    const isNodeOffline =
      !isMainGroup
      && (
        isRemoteNodeOffline(ownerNodeId, offlineRemoteNodeIds)
        || Boolean(tasksCtx?.snapshotsByNode?.[ownerNodeId]?.isOffline)
        || Boolean(tasksCtx?.getNodeSnapshot?.(ownerNodeId)?.isOffline)
      );

    if (isArchivedProject) {
      return [
        {
          id: 'open-project-detail',
          label: '项目详情',
          icon: <Info className="h-3.5 w-3.5" />,
          onSelect: () => handleOpenProjectDetailFromChannel(channel),
        },
        {
          id: 'restore-project',
          label: '取消归档',
          icon: <ArchiveRestore className="h-3.5 w-3.5" />,
          disabled: isNodeOffline,
          onSelect: () => handleRestoreProjectFromChannel(channel),
        },
        {
          id: 'hide-channel',
          label: '不显示',
          icon: <EyeOff className="h-3.5 w-3.5" />,
          onSelect: () => handleHideChannelRow(channel),
        },
      ];
    }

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
          label: '标为已读',
          icon: <CheckCheck className="h-3.5 w-3.5" />,
          onSelect: () => handleMarkChannelRead(channel),
        });
      }
      items.push(
        {
          id: 'open-project-detail',
          label: '项目详情',
          icon: <Info className="h-3.5 w-3.5" />,
          onSelect: () => handleOpenProjectDetailFromChannel(channel),
        },
        {
          id: 'hide-channel',
          label: '不显示',
          icon: <EyeOff className="h-3.5 w-3.5" />,
          onSelect: () => handleHideChannelRow(channel),
        },
      );
      return items;
    }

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
        label: '标为已读',
        icon: <CheckCheck className="h-3.5 w-3.5" />,
        onSelect: () => handleMarkChannelRead(channel),
      });
    }
    items.push({
      id: 'hide-channel',
      label: '不显示',
      icon: <EyeOff className="h-3.5 w-3.5" />,
      onSelect: () => handleHideChannelRow(channel),
    });
    return items;
  }, [
    channelContextMenu.state?.data,
    handleHideChannelRow,
    handleMarkChannelRead,
    handleOpenProjectDetailFromChannel,
    handleRestoreProjectFromChannel,
    offlineRemoteNodeIds,
    pinnedSet,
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
    const isPinned = pinnedSet.has(channel.id);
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
    const sidebarTitle = formatSidebarChannelTitle(display.title, isProjectGroup);
    const shouldPrefixSender = Boolean(
      resolvedLastSender
      && (isGroupRow || isOversight || resolvedLastSender !== sidebarTitle),
    );
    const subtitle = formattedLastMessagePreview
      ? (shouldPrefixSender ? `${resolvedLastSender}: ${formattedLastMessagePreview}` : formattedLastMessagePreview)
      : isMainGroup
        ? (onlineMemberCount > 0 ? `${onlineMemberCount} 位在线` : '暂无消息')
        : isProjectGroup
          ? (projectAgentCount > 0 ? `${projectAgentCount} 位成员` : '暂无消息')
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
    const ownerNodeId = !isMainGroup ? resolveChannelOwnerNodeId(channel) : null;
    const remoteNodeTag =
      !options?.hideNodeBadge
      && !isMainGroup
      && !isOversight
      && ownerNodeId
      && isRemoteNode(ownerNodeId, selfPeerId)
        ? (remotePlatformTagByNodeId.get(ownerNodeId) ?? null)
        : null;

    return (
      <div
        key={channel.id}
        data-pinned={isPinned ? 'true' : 'false'}
        onMouseDownCapture={(event) => {
          if (event.button === 2 || (event.button === 0 && event.ctrlKey)) {
            composerFocusBeforeContextMenuRef.current = {
              snapshot: captureComposerFocusSnapshot(activeChannelId, {
                allowRecentBlur: false,
                requireContent: true,
              }),
              capturedAt: Date.now(),
            };
          }
        }}
        onContextMenu={(event) => {
          const recentPointerCapture = composerFocusBeforeContextMenuRef.current;
          if (!recentPointerCapture || Date.now() - recentPointerCapture.capturedAt > 1_500) {
            composerFocusBeforeContextMenuRef.current = {
              snapshot: captureComposerFocusSnapshot(activeChannelId, {
                allowRecentBlur: false,
                requireContent: true,
              }),
              capturedAt: Date.now(),
            };
          }
          channelContextMenu.open(event, channel);
        }}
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
          className={`group flex w-full items-center gap-2 px-2 py-2 text-left transition-colors [clip-path:var(--gba-cut-sm)] ${
            isActive
              ? 'bg-[var(--gba-cta)] text-foreground'
              : isArchivedProject || isChannelOwnerOffline
                ? 'text-muted-foreground opacity-75 hover:bg-[var(--surface-hover)] hover:text-foreground/90'
                : isPinned
                  ? 'bg-[var(--surface-pinned)] text-foreground/90 hover:bg-[var(--surface-hover)]'
                  : 'text-foreground/90 hover:bg-[var(--surface-hover)]'
          }`}
        >
          <span aria-hidden="true" className="flex w-2 shrink-0 items-center justify-center">
            {isActive ? <span className="friday-gba-cursor" /> : null}
          </span>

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
            <div className="flex items-center justify-between gap-1.5">
              <span className="flex min-w-0 items-center gap-1.5 truncate text-[13px] font-medium">
                <span className="truncate" title={display.title}>{sidebarTitle}</span>
                {remoteNodeTag && (
                  <span
                    data-testid={`chat-channel-node-badge-${channel.id}`}
                    className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/50"
                  >
                    {remoteNodeTag}
                  </span>
                )}
                {isChannelOwnerOffline && (
                  <span
                    data-testid={`chat-channel-offline-badge-${channel.id}`}
                    className="shrink-0 text-[10px] font-medium text-muted-foreground/60"
                  >
                    离线
                  </span>
                )}
                {display.badge && (
                  <span className="shrink-0 text-[10px] font-normal text-muted-foreground/60">
                    {display.badge}
                  </span>
                )}
                {channel.autoWakePausedAt && (
                  <span
                    data-testid={`chat-channel-paused-badge-${channel.id}`}
                    className="shrink-0 bg-[#FFF4D8] px-1 py-0.5 text-[9px] font-medium leading-none text-[var(--gba-gold-text,#975800)] [clip-path:var(--gba-cut-sm)] dark:bg-[#FFD16A]/15"
                  >
                    已暂停
                  </span>
                )}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {isPinned && (
                  <PixelPinIcon
                    data-testid={`chat-channel-pinned-indicator-${channel.id}`}
                    aria-hidden="true"
                    className="h-2.5 w-2.5 shrink-0 text-muted-foreground/50"
                  />
                )}
                {timeLabel && (
                  <span className="text-[11px] tabular-nums text-muted-foreground/60">
                    {timeLabel}
                  </span>
                )}
              </span>
            </div>

            <div className="mt-0.5 flex items-center justify-between gap-1.5">
              <p className="truncate text-[12px] text-muted-foreground/75">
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
                  className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-[10px] font-semibold tabular-nums leading-none text-primary-foreground"
                >
                  {channel.unreadCount > 99 ? '99+' : channel.unreadCount}
                </span>
              )}
            </div>
          </div>
        </button>
      </div>
    );
  };

  const safePickerHighlightIndex =
    filteredCandidates.length > 0
      ? Math.max(0, Math.min(filteredCandidates.length - 1, pickerHighlightedIndex))
      : 0;

  const dmPickerPopover = (
    <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
      <DialogContent
        data-testid="chat-new-dm-popover"
        aria-label="选择成员发起单聊"
        wrapperClassName="z-[9899]"
        className="w-[400px] max-w-[92vw] overflow-hidden p-0"
      >
        <div className="border-b border-[var(--surface-hairline)] p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-foreground">发起单聊</h2>
            <button
              type="button"
              aria-label="关闭单聊选择"
              onClick={() => setPickerOpen(false)}
              className="flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <PixelCloseIcon className="h-3 w-3" />
            </button>
          </div>
          <input
            type="text"
            autoFocus
            aria-label="筛选单聊成员"
            value={pickerQuery}
            onChange={(event) => {
              setPickerQuery(event.target.value);
              setPickerHighlightedIndex(0);
            }}
            onKeyDown={(event) => {
              if (filteredCandidates.length === 0) return;
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setPickerHighlightedIndex((prev) => (prev + 1) % filteredCandidates.length);
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setPickerHighlightedIndex(
                  (prev) => (prev - 1 + filteredCandidates.length) % filteredCandidates.length,
                );
              } else if (event.key === 'Enter') {
                const chosen = filteredCandidates[safePickerHighlightIndex];
                if (chosen) {
                  event.preventDefault();
                  void handlePickDmCandidate(chosen);
                }
              }
            }}
            placeholder="搜索成员…"
            className="friday-gba-input h-8 w-full px-2.5 text-xs text-foreground placeholder:text-muted-foreground/65"
          />
        </div>

        <div className="friday-chat-channel-scroll max-h-80 space-y-0.5 overflow-y-auto overflow-x-hidden p-2 [scrollbar-gutter:stable]">
          {filteredCandidates.length === 0 ? (
            <div className="px-2 py-4 text-center text-[11px] text-muted-foreground">
              暂无可发起单聊的成员
            </div>
          ) : (
            filteredCandidates.map((candidate, index) => {
              const isHighlighted = index === safePickerHighlightIndex;
              const statusLabel = candidate.status === 'idle' ? null : getTaskStatusLabel(candidate.status);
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
              const projectLabel = !candidate.isOwner && labelText !== candidate.taskTitle ? candidate.taskTitle : null;
              const candidateNodeBadge = resolveNodeMachineBadge(
                candidate.nodeId,
                candidate.nodeName,
                effectiveNodes,
              );
              const showCandidateNodeBadge = Boolean(
                candidateNodeBadge
                && (!isLocalNode(candidate.nodeId, selfPeerId) || hasMultipleNodes),
              );
              const subtitle = [projectLabel, statusLabel].filter(Boolean).join(' · ');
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
              return (
                <button
                  key={candidate.key}
                  type="button"
                  data-testid={`chat-dm-candidate-${candidate.nodeId}-${candidate.taskId}-${testIdSuffix}`}
                  data-candidate-status={candidate.status}
                  title={[labelText, projectLabel, candidate.nodeName, statusLabel].filter(Boolean).join(' · ')}
                  disabled={startingKey === candidate.key}
                  onMouseEnter={() => setPickerHighlightedIndex(index)}
                  onClick={() => void handlePickDmCandidate(candidate)}
                  className={`flex w-full items-center gap-2 px-2 py-1.5 text-left transition-colors [clip-path:var(--gba-cut-sm)] disabled:opacity-50 ${
                    isHighlighted ? 'bg-[var(--gba-cta)] text-foreground' : 'hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  <span aria-hidden="true" className="flex w-2 shrink-0 items-center justify-center">
                    {isHighlighted ? <span className="friday-gba-cursor" /> : null}
                  </span>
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
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-foreground">
                        {labelText}
                      </span>
                      {showCandidateNodeBadge && (
                        <span
                          data-testid={`chat-dm-candidate-node-badge-${candidate.key}`}
                          className="font-pixel shrink-0 text-[9px] font-normal uppercase leading-none text-muted-foreground/70"
                        >
                          {candidateNodeBadge}
                        </span>
                      )}
                    </div>
                    {subtitle && (
                      <div className="truncate text-[10px] text-muted-foreground">
                        {subtitle}
                      </div>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );

  const isArchivedOpen = archivedExpanded || (Boolean(normalizedSearch) && archivedChannels.length > 0);
  const isOversightOpen = oversightExpanded || (Boolean(normalizedSearch) && oversightDmChannels.length > 0);
  const oversightPausedCount = oversightDmChannels.filter((ch) => Boolean(ch.autoWakePausedAt)).length;
  const hasVisibleMatchedChannels =
    flatActiveChannels.length > 0 || archivedChannels.length > 0 || oversightDmChannels.length > 0;

  return (
    <aside
      data-testid="group-chat-channel-sidebar"
      data-embedded={embedded ? 'true' : 'false'}
      aria-label="聊天会话列表"
      className={
        embedded
          ? 'relative flex h-full w-full flex-col bg-transparent'
          : 'relative flex h-full w-[256px] shrink-0 flex-col border-r border-[var(--surface-hairline)] bg-[var(--surface-sidebar)]'
      }
    >
      {hideSearchBar && hideInlineNewDmButton && (
        <div ref={pickerContainerRef} className="relative z-30">
          {dmPickerPopover}
        </div>
      )}
      {!hideSearchBar && (
        <div className="relative flex items-center gap-1.5 px-2.5 py-2.5" ref={pickerContainerRef}>
          <div className="relative flex-1">
            <PixelSearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" />
            <input
              type="text"
              aria-label="搜索会话"
              value={effectiveSearchQuery}
              onChange={(event) => setInternalSearchQuery(event.target.value)}
              placeholder="搜索会话…"
              className="friday-gba-input h-8 w-full pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground/55"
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
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
              pickerOpen
                ? 'bg-primary/15 text-primary dark:bg-[color-mix(in_srgb,var(--gba-brand)_20%,transparent)] dark:text-[var(--gba-blue)]'
                : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
            }`}
          >
            <MessageSquarePlus className="h-4 w-4" />
          </button>

          {dmPickerPopover}
        </div>
      )}

      <div
        data-testid="chat-channel-list-scroll"
        className={`friday-chat-channel-scroll min-h-0 flex-1 space-y-1 overflow-y-auto overflow-x-hidden pb-2 pl-2 pr-1.5 [scrollbar-gutter:stable] ${hideSearchBar ? 'pt-0.5' : ''}`}
      >
        {hideSearchBar && !hideInlineNewDmButton && (
          <div
            ref={pickerContainerRef}
            className="relative flex items-center justify-end px-1 pb-1"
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
                  ? 'bg-primary/15 text-primary dark:bg-[color-mix(in_srgb,var(--gba-brand)_20%,transparent)] dark:text-[var(--gba-blue)]'
                  : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>发起单聊</span>
            </button>
            {dmPickerPopover}
          </div>
        )}

        {normalizedSearch && hasVisibleMatchedChannels && (
          <div
            data-testid="sidebar-search-channels-section"
            className="px-2 pt-0.5 text-[10px] font-medium text-muted-foreground/75"
          >
            群聊与联系人
          </div>
        )}

        {normalizedSearch
        && !hasVisibleMatchedChannels
        && !messageSearchLoading
        && messageSearchSummary.length === 0 ? (
          <div className="px-2.5 py-6 text-center text-[11px] leading-relaxed text-muted-foreground/75">
            <span>没有匹配的会话</span>
          </div>
        ) : (
          <div data-testid="chat-flat-channel-list" className="space-y-0.5">
            {flatActiveChannels.map((channel) => renderChannelItem(channel))}

            {archivedChannels.length > 0 && (
              <div
                data-testid="chat-archived-section"
                className="mt-2 border-t border-[var(--surface-hairline)] pt-1.5"
              >
                <button
                  type="button"
                  data-testid="chat-archived-toggle"
                  aria-expanded={isArchivedOpen}
                  onClick={() => setArchivedExpanded((prev) => !prev)}
                  className="flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11px] font-medium text-muted-foreground/75 transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                >
                  <span className="truncate">
                    已归档 ({archivedChannels.length})
                  </span>
                  {isArchivedOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
                  )}
                </button>
                {isArchivedOpen && (
                  <div className="mt-0.5 space-y-0.5">
                    {archivedChannels.map((channel) => renderChannelItem(channel))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {normalizedSearch && (messageSearchLoading || messageSearchSummary.length > 0) && (
          <section
            data-testid="sidebar-search-messages-section"
            className="mt-2 space-y-1 border-t border-[var(--surface-hairline)] pt-2"
          >
            <div className="flex items-center justify-between px-2 text-[10px] font-medium text-muted-foreground/75">
              <span>聊天记录</span>
              {messageSearchLoading && (
                <span className="text-[9px] font-normal text-muted-foreground/70">搜索中…</span>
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
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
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
                        <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-primary dark:bg-[color-mix(in_srgb,var(--gba-brand)_20%,transparent)] dark:text-[var(--gba-blue)]">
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

      {oversightDmChannels.length > 0 && (
        <section
          data-testid="chat-oversight-section"
          className="shrink-0 border-t border-[var(--surface-hairline)] bg-[var(--surface-sidebar)]"
        >
          <button
            type="button"
            data-testid="chat-oversight-toggle"
            aria-expanded={isOversightOpen}
            onClick={() => setOversightExpanded((prev) => !prev)}
            className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[12px] font-medium text-muted-foreground/80">
                员工协作 ({oversightDmChannels.length})
              </span>
              {oversightPausedCount > 0 && (
                <span
                  data-testid="chat-oversight-paused-indicator"
                  className="shrink-0 rounded bg-[#FFF4D8] px-1 py-0.5 text-[9px] font-medium leading-none text-[var(--gba-gold-text,#975800)] dark:bg-[#FFD16A]/15"
                >
                  已暂停 {oversightPausedCount}
                </span>
              )}
            </div>
            {isOversightOpen ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
            )}
          </button>

          {isOversightOpen && (
            <div
              data-testid="chat-oversight-list"
              className="friday-chat-channel-scroll max-h-[38vh] space-y-0.5 overflow-y-auto overflow-x-hidden px-2 pb-2"
            >
              {oversightDmChannels.map((channel) =>
                renderChannelItem(channel, { hideNodeBadge: true, isOversight: true }),
              )}
            </div>
          )}
        </section>
      )}

      <AppContextMenu
        anchor={channelContextMenu.state?.anchor ?? null}
        items={channelContextMenuItems}
        onClose={channelContextMenu.close}
        ariaLabel="频道操作菜单"
        testId="chat-channel-context-menu"
      />

      <ChatConfirmActionModal
        action={pendingConfirmAction}
        onClose={() => setPendingConfirmAction(null)}
      />
    </aside>
  );
});

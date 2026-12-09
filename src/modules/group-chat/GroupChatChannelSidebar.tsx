import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, MessageSquarePlus } from 'lucide-react';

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
  isArchivedProjectChannel,
  isProjectGroupChannel,
  resolveBusyChannelByMember,
  resolveChannelDisplay,
  resolveProjectChannelTarget,
} from '@/modules/group-chat/channelDisplay';
import { GroupChannelAvatar, PokemonAvatar, readAvatarPokemonId } from '@/modules/group-chat/GroupChatAvatar';
import {
  getPokemonAvatarById,
  getPokemonAvatarForTask,
  getPokemonEasterEggTitle,
} from '@/modules/group-chat/pokemonAvatars';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import { COORDINATOR_TASK_ID, LOCAL_NODE_ID } from '@/shared/nodeRouting';
import {
  PixelCloseIcon,
  PixelDinoMark,
  PixelPinIcon,
  PixelPinOffIcon,
  PixelSearchIcon,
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
import { resolveNodeMachineBadge } from '@/modules/group-chat/structuredMentions';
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

const CHAT_SIDEBAR_SECTIONS_STORAGE_KEY = 'friday:chat-sidebar-sections';

type ChatSidebarSectionsState = {
  projectGroups: boolean;
  dms: boolean;
};

function readPersistedChatSidebarSections(): ChatSidebarSectionsState {
  if (typeof window === 'undefined') {
    return { projectGroups: true, dms: true };
  }
  try {
    const raw = window.localStorage.getItem(CHAT_SIDEBAR_SECTIONS_STORAGE_KEY);
    if (!raw) return { projectGroups: true, dms: true };
    const parsed = JSON.parse(raw) as Partial<ChatSidebarSectionsState> | null;
    return {
      projectGroups: typeof parsed?.projectGroups === 'boolean' ? parsed.projectGroups : true,
      dms: typeof parsed?.dms === 'boolean' ? parsed.dms : true,
    };
  } catch {
    return { projectGroups: true, dms: true };
  }
}

function writePersistedChatSidebarSections(state: ChatSidebarSectionsState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CHAT_SIDEBAR_SECTIONS_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or restricted storage errors.
  }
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
  if (isOwner) {
    return formatOwnerDisplayName(participant.sessionLabel);
  }
  const pWithMeta = participant as ParticipantWithAgentId;
  const meta = lookupAuthoritativeAgentMeta(
    {
      nodeId: participant.nodeId,
      agentId: pWithMeta.agentId,
      taskId: participant.taskId,
      sessionId: participant.sessionId,
    },
    agentAvatarIndex,
  );
  return meta?.name?.trim() || participant.label?.trim() || participant.sessionLabel?.trim() || null;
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
    if (primaryIsOwner && !rawSender.startsWith('星期五')) {
      const latestName = resolveParticipantLatestName(display.secondaryAgent, agentAvatarIndex);
      if (latestName) return latestName;
    }
  }

  // 5. Fallback: if rawSender was an old raw agentId present in the full-network index, resolve its latest name.
  if (agentAvatarIndex?.metaByAgentId) {
    for (const meta of agentAvatarIndex.metaByAgentId.values()) {
      if (meta.id === rawSender && meta.name?.trim()) {
        return meta.name.trim();
      }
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
  const effectiveDraftsByChannel = draftsByChannel ?? draftsContext?.draftsByChannel;
  const effectiveNodes = useMemo(
    () => nodes ?? groupChatContext?.memberNodes ?? [],
    [groupChatContext?.memberNodes, nodes],
  );
  const hasMultipleNodes = useMemo(() => {
    if (effectiveNodes.length > 1) return true;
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
  }, [channels, effectiveNodes.length, members]);
  // Filters the channel list by title or participant names when using the internal search bar.
  const [internalSearchQuery, setInternalSearchQuery] = useState('');
  const effectiveSearchQuery = externalSearchQuery !== undefined ? externalSearchQuery : internalSearchQuery;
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
  // Tracks manual expansion of the bottom "已归档项目群" section (collapsed by default).
  const [archivedSectionExpanded, setArchivedSectionExpanded] = useState(false);
  // Tracks collapsible state of "项目群" and "单聊" sections (both expanded by default, persisted in localStorage).
  const [chatSections, setChatSections] = useState<ChatSidebarSectionsState>(
    () => readPersistedChatSidebarSections(),
  );
  const didMountChatSectionsRef = useRef(false);
  useEffect(() => {
    if (!didMountChatSectionsRef.current) {
      didMountChatSectionsRef.current = true;
      return;
    }
    writePersistedChatSidebarSections(chatSections);
  }, [chatSections]);
  // Tracks activeChannelId so selecting/opening an archived project group auto-expands "已归档项目群".
  const [trackedActiveChannelId, setTrackedActiveChannelId] = useState<string | null>(null);

  const pickerContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pickerOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && typeof target.closest === 'function' && target.closest('[data-testid="chat-new-dm-button"]')) {
        return;
      }
      if (pickerContainerRef.current && !pickerContainerRef.current.contains(event.target as Node)) {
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
      const fields: Array<string | null | undefined> = [
        channel.title,
        channel.lastMessagePreview,
      ];
      for (const p of channel.participants) {
        fields.push(p.label, p.taskId, p.nodeName);
      }
      return matchesAnyFuzzyField(fields, normalizedSearch);
    });
  }, [channels, normalizedSearch]);

  const { pinnedIds, pinnedSet, togglePin, unpin } = usePinnedDmChannels();
  const { hiddenMap, hideChannel, unhideChannel, unhideChannels } = useHiddenChannels();

  useEffect(() => {
    const staleHiddenIds: string[] = [];
    for (const ch of channels) {
      const entry = hiddenMap[ch.id];
      if (entry && (ch.lastMessageId ?? 0) > entry.lastMessageId) {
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
    ): string => {
      const isOwner = member.role === 'owner' || member.taskId === COORDINATOR_TASK_ID;
      const memberNode = normalizeAvatarNodeId(member.nodeId);
      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId: memberNode,
          taskId: isOwner ? COORDINATOR_TASK_ID : member.taskId,
          sessionId: member.sessionId,
        },
        agentAvatarIndex,
      );
      if (authMeta?.name?.trim()) {
        return isOwner ? formatOwnerDisplayName(authMeta.name) : authMeta.name.trim();
      }
      if (isOwner) {
        return formatOwnerDisplayName(member.sessionLabel);
      }
      const matchedParticipant = channel.participants.find((p) => {
        if (p.kind === 'user') return false;
        if (normalizeAvatarNodeId(p.nodeId) !== memberNode) return false;
        if (member.sessionId?.trim() && p.sessionId?.trim()) {
          return p.sessionId.trim().toLowerCase() === member.sessionId.trim().toLowerCase();
        }
        return Boolean(member.taskId && p.taskId === member.taskId);
      });
      return (
        matchedParticipant?.label?.trim()
        || member.sessionLabel?.trim()
        || member.taskTitle?.trim()
        || member.taskId
        || '成员'
      );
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
    const getActivityTs = (ch: GroupChannelSummary) => {
      const ts = Date.parse(ch.lastMessageAt || ch.updatedAt || ch.createdAt || '');
      return Number.isFinite(ts) ? ts : 0;
    };
    return (rawList: GroupChannelSummary[]) => {
      const pinned: GroupChannelSummary[] = [];
      const unpinned: GroupChannelSummary[] = [];
      for (const ch of rawList) {
        if (pinnedSet.has(ch.id)) pinned.push(ch);
        else unpinned.push(ch);
      }
      pinned.sort((a, b) => {
        const diff = getActivityTs(b) - getActivityTs(a);
        if (diff !== 0) return diff;
        return (pinnedIndexById.get(a.id) ?? 0) - (pinnedIndexById.get(b.id) ?? 0);
      });
      unpinned.sort((a, b) => getActivityTs(b) - getActivityTs(a));
      return [...pinned, ...unpinned];
    };
  }, [pinnedIds, pinnedSet]);

  const activeProjectGroupChannels = useMemo(() => {
    const rawGroups = filteredChannels.filter(
      (ch) =>
        ch.id !== GROUP_MAIN_CHANNEL_ID
        && isProjectGroupChannel(ch)
        && !isArchivedProjectChannel(ch)
        && (Boolean(normalizedSearch) || !isChannelHidden(ch, hiddenMap)),
    );
    return sortChannelBucket(rawGroups);
  }, [filteredChannels, hiddenMap, normalizedSearch, sortChannelBucket]);

  const archivedProjectGroupChannels = useMemo(() => {
    const rawArchived = filteredChannels.filter(
      (ch) =>
        ch.id !== GROUP_MAIN_CHANNEL_ID
        && isArchivedProjectChannel(ch)
        && (ch.id === activeChannelId || Boolean(normalizedSearch) || !isChannelHidden(ch, hiddenMap)),
    );
    return sortChannelBucket(rawArchived);
  }, [activeChannelId, filteredChannels, hiddenMap, normalizedSearch, sortChannelBucket]);

  const selectedChannel = activeChannelId
    ? channels.find((ch) => ch.id === activeChannelId)
    : undefined;
  const activeArchivedChannelId =
    selectedChannel && isArchivedProjectChannel(selectedChannel) ? selectedChannel.id : null;

  if (trackedActiveChannelId !== activeArchivedChannelId) {
    setTrackedActiveChannelId(activeArchivedChannelId);
    if (activeArchivedChannelId) {
      setArchivedSectionExpanded(true);
    }
  }

  const isArchivedSectionOpen =
    archivedSectionExpanded
    || (Boolean(normalizedSearch) && archivedProjectGroupChannels.length > 0);
  const isProjectGroupsOpen = chatSections.projectGroups || Boolean(normalizedSearch);
  const isDmsOpen = chatSections.dms || Boolean(normalizedSearch);

  const dmChannels = useMemo(() => {
    const rawDms = filteredChannels.filter((ch) => {
      if (ch.id === GROUP_MAIN_CHANNEL_ID || isProjectGroupChannel(ch)) {
        return false;
      }
      if (!normalizedSearch && isChannelHidden(ch, hiddenMap)) {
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
      return !hasArchivedPeer;
    });
    return sortChannelBucket(rawDms);
  }, [agentAvatarIndex, filteredChannels, hiddenMap, normalizedSearch, sortChannelBucket]);

  const dmCandidates = useMemo(
    () => groupSessionMembersByTask(members, unassignedTasks, agentAvatarIndex).dmCandidates,
    [agentAvatarIndex, members, unassignedTasks],
  );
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

  const renderChannelItem = (channel: GroupChannelSummary) => {
    const isActive = Boolean(activeChannelId) && channel.id === activeChannelId;
    const isMainGroup = channel.id === GROUP_MAIN_CHANNEL_ID;
    const isProjectGroup = isProjectGroupChannel(channel);
    const isArchivedProject = isArchivedProjectChannel(channel);
    const isGroupRow = channel.kind === 'group' || isProjectGroup;
    const isPinned = !isMainGroup && pinnedSet.has(channel.id);
    const busyMemberNames = isGroupRow ? (busyMembersByGroupChannel.get(channel.id) ?? []) : [];
    const display = resolveChannelDisplay(channel);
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
    );
    const subtitle = channel.lastMessagePreview
      ? (resolvedLastSender ? `${resolvedLastSender}: ${channel.lastMessagePreview}` : channel.lastMessagePreview)
      : isMainGroup
        ? (onlineMemberCount > 0 ? `${onlineMemberCount} 位在线` : '全员协作总群')
        : isProjectGroup
          ? (projectAgentCount > 0 ? `${projectAgentCount} 位项目成员` : '项目专属群聊')
          : '暂无消息';
    const channelDraft = !isActive ? effectiveDraftsByChannel?.[channel.id] : undefined;
    const trimmedDraftText = channelDraft?.text.trim() ?? '';
    const hasDraftImages = (channelDraft?.pendingImages.length ?? 0) > 0;
    const hasDraftMentions = (channelDraft?.mentions.length ?? 0) > 0;
    const hasVisibleDraft = !isActive && (trimmedDraftText.length > 0 || hasDraftImages || hasDraftMentions);
    const draftMentionPrefix = hasDraftMentions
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
      dmPeerNodeBadge
      && dmPeerNodeId
      && (dmPeerNodeId !== LOCAL_NODE_ID || (dmPeerIsOwner && hasMultipleNodes)),
    );

    return (
      <div
        key={channel.id}
        data-pinned={isPinned ? 'true' : 'false'}
        className="group/row relative"
      >
        <button
          type="button"
          data-testid={`chat-channel-item-${channel.id}`}
          data-active={isActive ? 'true' : 'false'}
          data-pinned={isPinned ? 'true' : 'false'}
          data-archived={isArchivedProject ? 'true' : 'false'}
          onClick={() => {
            if (hiddenMap[channel.id]) {
              unhideChannel(channel.id);
            }
            onSelectChannel(channel.id);
          }}
          className={`group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
            isActive
              ? 'bg-primary/15 text-foreground'
              : isArchivedProject
                ? 'text-muted-foreground hover:bg-accent/55 hover:text-foreground/90'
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
              busyMemberNames.length > 0 ? `${busyMemberNames.join('、')} 正在处理中…` : undefined
            }
            size="md"
            dimmed={isArchivedProject}
          />

          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-1.5">
              <span className="flex min-w-0 items-center gap-1 truncate text-[13px] font-medium">
                <span className="truncate" title={display.title}>{display.title}</span>
                {showDmPeerNodeBadge && (
                  <span
                    data-testid={`chat-channel-node-badge-${channel.id}`}
                    className="font-pixel shrink-0 rounded bg-muted/90 px-1 py-0.5 text-[8px] font-medium leading-none text-muted-foreground"
                  >
                    {dmPeerNodeBadge}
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
              {channel.unreadCount > 0 && (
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
          <div className="absolute right-2 top-1.5 flex items-center gap-0.5 opacity-0 transition-all focus-within:opacity-100 group-focus-within/row:opacity-100 group-hover/row:opacity-100">
            <button
              type="button"
              data-testid={`chat-channel-pin-${channel.id}`}
              aria-label={isPinned ? `取消置顶「${display.title}」` : `置顶「${display.title}」`}
              aria-pressed={isPinned}
              title={isPinned ? '取消置顶' : '置顶单聊'}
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
              aria-label={`关闭会话「${display.title}」`}
              title="从列表关闭"
              onClick={(event) => {
                event.stopPropagation();
                hideChannel(channel.id, channel.lastMessageId ?? 0);
                if (isPinned) {
                  unpin(channel.id);
                }
                if (isActive) {
                  onSelectChannel(GROUP_MAIN_CHANNEL_ID);
                }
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

  const dmPickerPopover = pickerOpen ? (
    <div
      data-testid="chat-new-dm-popover"
      role="dialog"
      aria-label="选择成员发起单聊"
      className="absolute left-2 right-2 top-full z-30 mt-1 overflow-hidden rounded-lg border border-border/75 bg-popover/95 shadow-xl backdrop-blur-md"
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

      <div className="max-h-80 space-y-0.5 overflow-y-auto p-1.5">
        {filteredCandidates.length === 0 ? (
          <div className="px-2 py-4 text-center text-[11px] text-muted-foreground">
            暂无可发起单聊的成员
          </div>
        ) : (
          filteredCandidates.map((candidate) => {
            const statusLabel = getTaskStatusLabel(candidate.status);
            const labelText = candidate.isOwner
              ? formatOwnerDisplayName(candidate.displayName)
              : candidate.displayName;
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
              && (candidate.nodeId !== LOCAL_NODE_ID || hasMultipleNodes),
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
  ) : null;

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

      <div className={`min-h-0 flex-1 space-y-1 overflow-y-auto px-2 pb-3 ${hideSearchBar ? 'pt-2' : ''}`}>
        {mainGroupChannel && (
          <div className="pb-1">
            {renderChannelItem(mainGroupChannel)}
          </div>
        )}

        {activeProjectGroupChannels.length > 0 && (() => {
          const projectGroupsUnread = activeProjectGroupChannels.reduce(
            (sum, ch) => sum + Math.max(0, ch.unreadCount || 0),
            0,
          );
          return (
            <div data-testid="chat-project-groups-section" className="pb-1">
              <div className="flex items-center justify-between gap-1 px-1.5 pb-1 pt-1.5">
                <button
                  type="button"
                  data-testid="chat-project-groups-toggle"
                  aria-expanded={isProjectGroupsOpen}
                  onClick={() =>
                    setChatSections((prev) => ({ ...prev, projectGroups: !prev.projectGroups }))
                  }
                  className="flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] font-medium text-muted-foreground/80 transition-colors hover:bg-accent/50 hover:text-foreground"
                >
                  {isProjectGroupsOpen ? (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0" />
                  )}
                  <span className="truncate">项目群 ({activeProjectGroupChannels.length})</span>
                </button>
                {!isProjectGroupsOpen && projectGroupsUnread > 0 && (
                  <span
                    data-testid="chat-project-groups-unread"
                    className="font-pixel inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-sm bg-destructive/90 px-1 text-[8px] font-semibold tabular-nums leading-none text-destructive-foreground"
                  >
                    {projectGroupsUnread > 99 ? '99+' : projectGroupsUnread}
                  </span>
                )}
              </div>
              {isProjectGroupsOpen && (
                <div className="space-y-0.5">
                  {activeProjectGroupChannels.map((channel) => renderChannelItem(channel))}
                </div>
              )}
            </div>
          );
        })()}

        {(() => {
          const dmUnread = dmChannels.reduce(
            (sum, ch) => sum + Math.max(0, ch.unreadCount || 0),
            0,
          );
          return (
            <div data-testid="chat-dms-section">
              <div
                ref={hideSearchBar && !hideInlineNewDmButton ? pickerContainerRef : undefined}
                className="relative flex items-center justify-between gap-1 px-1.5 pb-1 pt-2"
              >
                <button
                  type="button"
                  data-testid="chat-dms-toggle"
                  aria-expanded={isDmsOpen}
                  onClick={() => setChatSections((prev) => ({ ...prev, dms: !prev.dms }))}
                  className="flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] font-medium text-muted-foreground/80 transition-colors hover:bg-accent/50 hover:text-foreground"
                >
                  {isDmsOpen ? (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0" />
                  )}
                  <span className="truncate">单聊 ({dmChannels.length})</span>
                </button>

                <div className="flex shrink-0 items-center gap-1">
                  {!isDmsOpen && dmUnread > 0 && (
                    <span
                      data-testid="chat-dms-unread"
                      className="font-pixel inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-sm bg-destructive/90 px-1 text-[8px] font-semibold tabular-nums leading-none text-destructive-foreground"
                    >
                      {dmUnread > 99 ? '99+' : dmUnread}
                    </span>
                  )}

                  {hideSearchBar && !hideInlineNewDmButton && (
                    <>
                      <button
                        type="button"
                        data-testid="chat-new-dm-button"
                        aria-label="发起单聊"
                        aria-expanded={pickerOpen}
                        title="发起单聊"
                        onClick={() => setPickerOpen((prev) => !prev)}
                        className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                          pickerOpen
                            ? 'bg-primary/15 text-primary'
                            : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground'
                        }`}
                      >
                        <MessageSquarePlus className="h-3.5 w-3.5" />
                      </button>
                      {dmPickerPopover}
                    </>
                  )}
                </div>
              </div>

              {isDmsOpen && (
                dmChannels.length === 0 ? (
                  <div className="flex flex-col items-center gap-1.5 px-2.5 py-5 text-center text-[11px] leading-relaxed text-muted-foreground/75">
                    {normalizedSearch && <PixelDinoMark className="h-7 w-auto text-muted-foreground/30" />}
                    <span>{normalizedSearch ? '没有匹配的会话' : '点击发起单聊图标或右栏成员即可发起单聊'}</span>
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {dmChannels.map((channel) => renderChannelItem(channel))}
                  </div>
                )
              )}
            </div>
          );
        })()}

        {archivedProjectGroupChannels.length > 0 && (
          <section
            data-testid="chat-archived-groups-section"
            className="mt-2 border-t border-border/50 pt-2"
          >
            <button
              type="button"
              data-testid="chat-archived-groups-toggle"
              aria-expanded={isArchivedSectionOpen}
              onClick={() => setArchivedSectionExpanded((prev) => !prev)}
              className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
            >
              {isArchivedSectionOpen ? (
                <ChevronDown className="h-3 w-3 shrink-0" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0" />
              )}
              <span className="truncate">已归档项目群 ({archivedProjectGroupChannels.length})</span>
            </button>
            {isArchivedSectionOpen && (
              <div className="mt-1 space-y-0.5">
                {archivedProjectGroupChannels.map((channel) => renderChannelItem(channel))}
              </div>
            )}
          </section>
        )}
      </div>
    </aside>
  );
});

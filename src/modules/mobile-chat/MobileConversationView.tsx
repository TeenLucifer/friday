import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ChevronLeft, MoreHorizontal, X } from 'lucide-react';

import {
  buildOfflineRemoteNodeIdSet,
  getMemberBusyKey,
  GROUP_MAIN_CHANNEL_ID,
  isAgentToAgentDmChannel,
  isArchivedAgentTarget,
  isArchivedProjectChannel,
  isProjectGroupChannel,
  isRemoteNodeOffline,
  lookupAuthoritativeAgentMeta,
  mergeChatNodeStatuses,
  readAvatarPokemonId,
  resolveBusyChannelByMember,
  resolveChannelDisplay,
  useGroupChat,
  useGroupChatDraftsOptional,
  type ComposerBusyActor,
  type PendingChatImage,
  type ResolveStructuredMentionContext,
  type SelectedComposerMention,
  PixelBusyMatrix,
} from '@/modules/group-chat';
import {
  MobileComposer,
  type MobileComposerHandle,
  type MobileComposerReadOnlyReason,
} from '@/modules/mobile-chat/MobileComposer';
import {
  formatMobileTimeDivider,
  MobileMessageBubble,
  shouldMergeConsecutiveMessages,
  shouldShowTimestampDivider,
  type MobileMessageQuote,
} from '@/modules/mobile-chat/MobileMessageBubble';
import { useNodes } from '@/modules/nodes';
import { COORDINATOR_TASK_ID, getCurrentSelfPeerId, normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMessage,
  MobileFilePreviewTarget,
} from '@/shared/types';
import { useMobileGallery } from '@/modules/mobile-chat/hooks/useMobileGallery';
import { ConfirmDialog, ImageLightboxModal } from '@/shared/ui';

export type MobileConversationViewProps = {
  channelId: string;
  highlightMsgUid?: string;
  onBack: () => void;
  onOpenInfo: (channelId: string) => void;
  onOpenFile: (target: MobileFilePreviewTarget) => void;
  onStartDmChannel?: (channelId: string) => void;
  registerOverlayDismiss?: (dismiss: (() => void) | null) => void;
};

async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback below.
  }
  if (typeof document === 'undefined' || !document.body) return false;
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', 'true');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function buildFallbackChannel(channelId: string): GroupChannelSummary {
  const now = new Date().toISOString();
  return {
    id: channelId,
    kind: channelId === GROUP_MAIN_CHANNEL_ID || channelId.startsWith('project:') ? 'group' : 'dm',
    title: channelId === GROUP_MAIN_CHANNEL_ID ? '全员群' : '会话',
    participants: [],
    createdAt: now,
    updatedAt: now,
    lastMessageSortKey: null,
    lastMessageAt: null,
    lastMessagePreview: null,
    lastSenderName: null,
    unreadCount: 0,
  };
}

/**
 * Full-screen mobile IM conversation page:
 * - Single clean 48px + safe-area topbar (`‹` back, centered title, busy actors above the input, right `⋯` info)
 * - Pixel-cut message stream with 5-min timestamp dividers, 3-min sender merging, long-press floating pill bar
 * - History browse mode for search jumps (cleanly exited on unmount) with floating「回到底部」pill
 * - Scroll-height anchoring when prepending older messages, overlay back-button dismissal, and minimalist MobileComposer
 */
export const MobileConversationView = memo(function MobileConversationView({
  channelId,
  highlightMsgUid,
  onBack,
  onOpenInfo,
  onOpenFile,
  onStartDmChannel,
  registerOverlayDismiss,
}: MobileConversationViewProps) {
  const {
    deleteMessage,
    channels,
    activeChannelId,
    activeChannel,
    messagesByChannel,
    messages: activeMessages,
    hasMore,
    isLoading,
    isLoadingOlder,
    isSending,
    members,
    unassignedTasks,
    memberNodes,
    agentAvatarIndex,
    blobSyncVersion,
    sendNotice,
    clearSendNotice,
    selectChannel,
    loadOlderMessages,
    sendMessage,
    markRead,
    startDmChannel,
    historyBrowse,
    jumpToMessageAround,
    loadHistoryBrowseBefore,
    loadHistoryBrowseAfter,
    exitHistoryBrowse,
  } = useGroupChat();

  const { nodes: workbenchNodes, selfPeerId: ctxSelfPeerId } = useNodes();
  const selfPeerId = ctxSelfPeerId || getCurrentSelfPeerId();
  const draftsCtx = useGroupChatDraftsOptional();

  // Fallback local draft states when mounted without GroupChatDraftsProvider (e.g. isolated tests).
  const [localDraftText, setLocalDraftText] = useState('');
  const [localDraftMentions, setLocalDraftMentions] = useState<SelectedComposerMention[]>([]);
  const [localPendingImages, setLocalPendingImages] = useState<PendingChatImage[]>([]);
  const [localReplyQuote, setLocalReplyQuote] = useState<MobileMessageQuote | null>(null);

  // Scoped per-channel transient overlay states (auto-cleared on channelId change without setState in effect).
  const [actionBarState, setActionBarState] = useState<{ channelId: string; msgUid: string } | null>(null);
  const [flashingState, setFlashingState] = useState<{ channelId: string; msgUid: string } | null>(null);
  const [toastState, setToastState] = useState<{ channelId: string; text: string } | null>(null);
  const [scrolledAwayChannelId, setScrolledAwayChannelId] = useState<string | null>(null);
  // Scope destructive actions to the conversation that opened the menu.
  const [deleteTarget, setDeleteTarget] = useState<{ channelId: string; msgUid: string } | null>(null);
  // Keep Back and repeated taps from dismissing or submitting a pending request twice.
  const [deleting, setDeleting] = useState(false);
  const deleteUid = deleteTarget?.channelId === channelId ? deleteTarget.msgUid : null;
  const requestDelete = useCallback((msgUid: string) => setDeleteTarget({ channelId, msgUid }), [channelId]);
  const { gallery, openGallery, closeGallery } = useMobileGallery();
  // Mirrors whether MobileComposer's `@` mention picker is open for shell back-button overlay dismissal.
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false);

  const activeActionMsgUid = actionBarState?.channelId === channelId ? actionBarState.msgUid : null;
  const flashingMsgUid = flashingState?.channelId === channelId ? flashingState.msgUid : null;
  const transientToast = toastState?.channelId === channelId ? toastState.text : null;
  const isNearBottom = scrolledAwayChannelId !== channelId;

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<MobileComposerHandle | null>(null);
  const lastJumpSignatureRef = useRef<string | null>(null);
  const prevChannelIdRef = useRef<string | null>(null);
  const prevMessageCountRef = useRef<number>(0);
  const lastMarkedKeyRef = useRef<string | null>(null);
  const pendingPrependAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const historyBrowseChannelRef = useRef<string | null>(null);
  const exitHistoryBrowseRef = useRef(exitHistoryBrowse);

  const setActiveActionMsgUid = useCallback(
    (msgUid: string | null) => {
      setActionBarState(msgUid ? { channelId, msgUid } : null);
    },
    [channelId],
  );

  const showTransientToast = useCallback(
    (text: string) => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      setToastState({ channelId, text });
      toastTimerRef.current = window.setTimeout(() => {
        setToastState((prev) => (prev?.channelId === channelId && prev.text === text ? null : prev));
        toastTimerRef.current = null;
      }, 1800);
    },
    [channelId],
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  // Sync active channel with GroupChatContext.
  useEffect(() => {
    if (channelId && activeChannelId !== channelId) {
      selectChannel(channelId);
    }
  }, [activeChannelId, channelId, selectChannel]);

  // Register highest-priority overlay dismissal handler for mobile back button (M-P1-2).
  useEffect(() => {
    if (!registerOverlayDismiss) return undefined;
    if (deleteUid) {
      // The shell clears its one-shot handler before calling it. Keep consuming Back
      // until the request settles, including a second press on a slow connection.
      const dismissDelete = () => {
        if (deleting) registerOverlayDismiss(dismissDelete);
        else setDeleteTarget(null);
      };
      registerOverlayDismiss(dismissDelete);
    } else if (gallery) {
      registerOverlayDismiss(closeGallery);
    } else if (activeActionMsgUid) {
      registerOverlayDismiss(() => setActionBarState(null));
    } else if (mentionPickerOpen) {
      registerOverlayDismiss(() => composerRef.current?.dismissMentionPicker());
    } else {
      registerOverlayDismiss(null);
    }
    return () => {
      registerOverlayDismiss(null);
    };
  }, [activeActionMsgUid, closeGallery, deleteUid, deleting, gallery, mentionPickerOpen, registerOverlayDismiss]);

  const channel = useMemo<GroupChannelSummary>(() => {
    if (activeChannel?.id === channelId) return activeChannel;
    return channels.find((item) => item.id === channelId) ?? buildFallbackChannel(channelId);
  }, [activeChannel, channelId, channels]);

  const isProjectGroup = isProjectGroupChannel(channel);
  const isArchivedProjectGroup = isArchivedProjectChannel(channel);
  const isGroupChannel =
    isProjectGroup || channel.id === GROUP_MAIN_CHANNEL_ID || channel.kind === 'group';
  const isMainGroup = isGroupChannel && !isProjectGroup;
  const isTransparentAgentDm = !isGroupChannel && isAgentToAgentDmChannel(channel);

  const mergedNodeStatuses = useMemo(
    () => mergeChatNodeStatuses(memberNodes, workbenchNodes),
    [memberNodes, workbenchNodes],
  );
  const offlineRemoteNodeIds = useMemo(
    () => buildOfflineRemoteNodeIdSet(mergedNodeStatuses),
    [mergedNodeStatuses],
  );

  const isOwnerOffline = useMemo(() => {
    if (isMainGroup || isTransparentAgentDm) return false;
    if (channel.ownerOffline) return true;
    const ownerNode =
      channel.projectNodeId?.trim()
      || channel.participants.find((p) => p.kind !== 'user')?.nodeId?.trim();
    return Boolean(ownerNode && isRemoteNodeOffline(ownerNode, offlineRemoteNodeIds));
  }, [channel.ownerOffline, channel.participants, channel.projectNodeId, isMainGroup, isTransparentAgentDm, offlineRemoteNodeIds]);

  const readOnlyReason: MobileComposerReadOnlyReason = isTransparentAgentDm
    ? 'oversight'
    : isArchivedProjectGroup
      ? 'archived'
      : isOwnerOffline
        ? 'owner_offline'
        : null;

  const channelDisplay = useMemo(
    () => resolveChannelDisplay(channel, agentAvatarIndex),
    [agentAvatarIndex, channel],
  );

  const agentParticipants = useMemo(
    () => channel.participants.filter((p) => p.kind !== 'user'),
    [channel.participants],
  );

  // Compute busy members scoped strictly to this channel for the perched composer row.
  const busyChannelByMember = useMemo(
    () => resolveBusyChannelByMember(channels, members, messagesByChannel),
    [channels, members, messagesByChannel],
  );

  const busyActors = useMemo<ComposerBusyActor[]>(() => {
    if (isArchivedProjectGroup) return [];
    const busyMembers = members.filter(
      (member) =>
        Boolean(member.alive && member.busy)
        && !isArchivedAgentTarget(
          {
            nodeId: member.nodeId,
            agentId: member.agentId,
            taskId: member.taskId,
            sessionId: member.sessionId,
            memberId: member.memberId,
          },
          agentAvatarIndex,
        ),
    );
    if (busyMembers.length === 0) return [];

    const resolveName = (
      member: (typeof busyMembers)[number],
      participantLabel?: string | null,
    ): string => {
      const nodeId = normalizePeerId(member.nodeId, selfPeerId);
      const isOwner = member.role === 'owner' || member.taskId === COORDINATOR_TASK_ID;
      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId,
          agentId: member.agentId,
          taskId: isOwner ? COORDINATOR_TASK_ID : member.taskId,
          sessionId: member.sessionId,
        },
        agentAvatarIndex,
      );
      return (
        authMeta?.name?.trim()
        || participantLabel?.trim()
        || member.sessionLabel?.trim()
        || (isOwner ? '星期五' : member.taskTitle?.trim() || member.taskId)
      );
    };

    const actors: ComposerBusyActor[] = [];
    const addActor = (key: string, member: (typeof busyMembers)[number], label?: string | null) => {
      actors.push({
        key,
        isOwner: member.role === 'owner' || member.taskId === COORDINATOR_TASK_ID,
        taskId: member.taskId,
        nodeId: normalizePeerId(member.nodeId, selfPeerId),
        sessionId: member.sessionId ?? null,
        avatarPokemonId: readAvatarPokemonId(member),
        displayName: resolveName(member, label),
      });
    };
    const seen = new Set<string>();

    if (isMainGroup) {
      for (const member of busyMembers) {
        const attributed = busyChannelByMember.get(getMemberBusyKey(member));
        if (attributed && attributed !== channel.id) continue;
        const key =
          member.memberId
          || `${normalizePeerId(member.nodeId, selfPeerId)}:${member.taskId}:${member.sessionId ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        addActor(key, member);
      }
    } else {
      for (const participant of agentParticipants) {
        const pNode = normalizePeerId(participant.nodeId, selfPeerId);
        const pMeta = participant as typeof participant & { agentId?: string | null };
        const pAgentId = pMeta.agentId?.trim() || null;
        const pSession = participant.sessionId?.trim().toLowerCase() || null;
        const found = busyMembers.find((member) => {
          if (normalizePeerId(member.nodeId, selfPeerId) !== pNode) return false;
          if (pSession && member.sessionId?.trim()) {
            return member.sessionId.trim().toLowerCase() === pSession;
          }
          if (pAgentId && member.agentId?.trim()) {
            return member.agentId.trim() === pAgentId;
          }
          if (pSession || pAgentId) return false;
          return Boolean(participant.taskId && member.taskId === participant.taskId);
        });
        if (!found) continue;
        const attributed = busyChannelByMember.get(getMemberBusyKey(found));
        if (attributed && attributed !== channel.id) continue;
        const key = found.memberId || `${pNode}:${found.taskId}:${found.sessionId ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        addActor(key, found, participant.label || participant.sessionLabel);
      }
    }

    return actors;
  }, [
    agentAvatarIndex,
    agentParticipants,
    busyChannelByMember,
    channel.id,
    isArchivedProjectGroup,
    isMainGroup,
    members,
    selfPeerId,
  ]);

  const idleSubtitle = useMemo<string | null>(() => {
    if (isArchivedProjectGroup) return '已归档';
    if (isTransparentAgentDm) return '协作旁观';
    if (isGroupChannel) {
      const count = isMainGroup
        ? Math.max(agentParticipants.length, members.length)
        : agentParticipants.length;
      return count > 0 ? `${count} 人` : null;
    }
    return null;
  }, [
    agentParticipants.length,
    isArchivedProjectGroup,
    isGroupChannel,
    isMainGroup,
    isTransparentAgentDm,
    members.length,
  ]);

  // History browse mode & displayed messages.
  const isHistoryBrowseMode = Boolean(historyBrowse && historyBrowse.channelId === channelId);
  const liveMessages = useMemo(
    () => (activeChannelId === channelId ? activeMessages : (messagesByChannel[channelId] ?? [])),
    [activeChannelId, activeMessages, channelId, messagesByChannel],
  );
  const displayedMessages = isHistoryBrowseMode && historyBrowse ? historyBrowse.messages : liveMessages;
  const effectiveHasMore = isHistoryBrowseMode && historyBrowse ? historyBrowse.hasMoreBefore : hasMore;
  const effectiveIsLoadingOlder = isHistoryBrowseMode && historyBrowse
    ? historyBrowse.isLoadingBefore
    : isLoadingOlder;

  useEffect(() => {
    historyBrowseChannelRef.current = isHistoryBrowseMode ? channelId : null;
    exitHistoryBrowseRef.current = exitHistoryBrowse;
  }, [channelId, exitHistoryBrowse, isHistoryBrowseMode]);

  // Exit stale history browse state on unmount so re-entering the channel shows live tail (M-P1-6).
  useEffect(() => {
    return () => {
      if (historyBrowseChannelRef.current) {
        exitHistoryBrowseRef.current?.();
      }
    };
  }, []);

  // Trigger context jump when `highlightMsgUid` is provided; exit stale history browse when cleared.
  useEffect(() => {
    const cleanUid = highlightMsgUid?.trim() || '';
    if (!cleanUid) {
      lastJumpSignatureRef.current = null;
      if (isHistoryBrowseMode) {
        exitHistoryBrowse?.();
      }
      return;
    }
    const signature = `${channelId}::${cleanUid}`;
    if (lastJumpSignatureRef.current === signature) return;
    lastJumpSignatureRef.current = signature;

    const triggerJump = async () => {
      if (jumpToMessageAround) {
        await jumpToMessageAround(channelId, cleanUid);
      }
      setFlashingState({ channelId, msgUid: cleanUid });
    };
    void triggerJump();
  }, [channelId, exitHistoryBrowse, highlightMsgUid, isHistoryBrowseMode, jumpToMessageAround]);

  // Scroll highlighted message into view & clear flash after 3 seconds.
  useEffect(() => {
    if (!flashingMsgUid) return undefined;
    const container = scrollContainerRef.current;
    const escapedUid =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(flashingMsgUid)
        : flashingMsgUid.replace(/["\\]/g, '\\$&');
    const target = container?.querySelector<HTMLElement>(`[data-msg-uid="${escapedUid}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    const timer = window.setTimeout(() => {
      setFlashingState((prev) =>
        prev?.channelId === channelId && prev.msgUid === flashingMsgUid ? null : prev,
      );
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [channelId, displayedMessages, flashingMsgUid]);

  // Anchor scroll position when prepending older messages, otherwise auto-scroll to bottom on new live messages (M-P1-6).
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    const switchedChannel = prevChannelIdRef.current !== channelId;
    const grew = displayedMessages.length > prevMessageCountRef.current;
    prevChannelIdRef.current = channelId;
    prevMessageCountRef.current = displayedMessages.length;

    if (!container) return;

    if (switchedChannel) {
      pendingPrependAnchorRef.current = null;
      if (!isHistoryBrowseMode && !flashingMsgUid) {
        container.scrollTop = container.scrollHeight;
      }
      return;
    }

    const prependAnchor = pendingPrependAnchorRef.current;
    if (prependAnchor && grew) {
      pendingPrependAnchorRef.current = null;
      const heightDelta = container.scrollHeight - prependAnchor.prevScrollHeight;
      if (heightDelta > 0) {
        container.scrollTop = prependAnchor.prevScrollTop + heightDelta;
      }
      return;
    }

    if (!isHistoryBrowseMode && !flashingMsgUid && grew && isNearBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }, [channelId, displayedMessages.length, flashingMsgUid, isHistoryBrowseMode, isNearBottom]);

  // Deduplicated markRead triggered only when the latest live message's sortKey advances.
  const latestLiveSortKey = !isHistoryBrowseMode
    ? (displayedMessages[displayedMessages.length - 1]?.sortKey ?? null)
    : null;

  useEffect(() => {
    if (!latestLiveSortKey) return;
    const markKey = `${channelId}::${latestLiveSortKey}`;
    if (lastMarkedKeyRef.current === markKey) return;
    lastMarkedKeyRef.current = markKey;
    void markRead(latestLiveSortKey, channelId);
  }, [channelId, latestLiveSortKey, markRead]);

  // Mention & sender lookup maps.
  const mentionContext = useMemo<ResolveStructuredMentionContext>(
    () => ({
      members,
      participants: channel.participants,
      nodes: mergedNodeStatuses,
      agentAvatarIndex,
    }),
    [agentAvatarIndex, channel.participants, members, mergedNodeStatuses],
  );

  const ownerSessionLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      const isOwner = member.role === 'owner' || member.taskId === COORDINATOR_TASK_ID;
      const sid = member.sessionId?.trim();
      const label = member.sessionLabel?.trim();
      if (isOwner && sid && label) {
        map.set(`${normalizePeerId(member.nodeId, selfPeerId)}:${sid}`, label);
        if (!map.has(sid)) map.set(sid, label);
      }
    }
    return map;
  }, [members, selfPeerId]);

  const memberAvatarIdByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const member of members) {
      const avatarId = readAvatarPokemonId(
        member as (typeof members)[number] & { avatarPokemonId?: number | null },
      );
      if (avatarId === null) continue;
      const nid = normalizePeerId(member.nodeId, selfPeerId);
      const sid = member.sessionId?.trim();
      if (sid) map.set(`${nid}:${member.taskId}:${sid}`, avatarId);
      if (!map.has(`${nid}:${member.taskId}`)) map.set(`${nid}:${member.taskId}`, avatarId);
    }
    return map;
  }, [members, selfPeerId]);

  const participantNameLookup = useMemo(() => {
    const bySession = new Map<string, string>();
    const byTask = new Map<string, string>();
    for (const p of channel.participants) {
      if (p.kind === 'user') continue;
      const pNode = normalizePeerId(p.nodeId, selfPeerId);
      const isOwner = p.kind === 'owner' || p.taskId === COORDINATOR_TASK_ID;
      const rawLabel = p.label?.trim() || '';
      const name = isOwner
        ? (rawLabel && rawLabel !== COORDINATOR_TASK_ID && rawLabel !== '星期五' ? rawLabel : '')
        : (rawLabel || p.sessionLabel?.trim() || '');
      if (!name) continue;
      if (p.sessionId?.trim()) {
        bySession.set(`${pNode}:${p.sessionId.trim().toLowerCase()}`, name);
      }
      const tid = isOwner ? COORDINATOR_TASK_ID : p.taskId?.trim();
      if (tid && !byTask.has(`${pNode}:${tid}`)) {
        byTask.set(`${pNode}:${tid}`, name);
      }
    }
    return { bySession, byTask };
  }, [channel.participants, selfPeerId]);

  // Draft bindings (prefer GroupChatDraftsContext, fall back to local state).
  const storedDraft = draftsCtx?.draftsByChannel[channelId];
  const draftText = draftsCtx ? (storedDraft?.text ?? '') : localDraftText;
  const draftMentions = draftsCtx ? (storedDraft?.mentions ?? []) : localDraftMentions;
  const pendingImages = draftsCtx ? (storedDraft?.pendingImages ?? []) : localPendingImages;
  const replyQuote = draftsCtx ? (storedDraft?.replyQuote ?? null) : localReplyQuote;

  const handleDraftTextChange = useCallback(
    (nextText: string) => {
      if (draftsCtx) {
        draftsCtx.setChannelDraftText(channelId, nextText);
      } else {
        setLocalDraftText(nextText);
      }
    },
    [channelId, draftsCtx],
  );

  const handleDraftMentionsChange = useCallback(
    (nextMentions: SelectedComposerMention[]) => {
      if (draftsCtx) {
        draftsCtx.setChannelDraftMentions(channelId, nextMentions);
      } else {
        setLocalDraftMentions(nextMentions);
      }
    },
    [channelId, draftsCtx],
  );

  const handlePendingImagesChange = useCallback(
    (updater: PendingChatImage[] | ((prev: PendingChatImage[]) => PendingChatImage[])) => {
      if (draftsCtx) {
        draftsCtx.setChannelDraftImages(channelId, updater);
      } else {
        setLocalPendingImages(updater);
      }
    },
    [channelId, draftsCtx],
  );

  const handleSetReplyQuote = useCallback(
    (quote: MobileMessageQuote | null) => {
      if (draftsCtx) {
        draftsCtx.setChannelDraftReplyQuote(channelId, quote);
      } else {
        setLocalReplyQuote(quote);
      }
    },
    [channelId, draftsCtx],
  );

  const handleCopyMessage = useCallback(
    (text: string) => {
      void copyToClipboard(text).then((ok) => {
        if (ok) showTransientToast('已复制');
      });
    },
    [showTransientToast],
  );

  async function confirmDelete() {
    if (!deleteUid || !deleteMessage || readOnlyReason || deleting) return;
    setDeleting(true);
    try {
      const result = await deleteMessage(deleteUid, channelId);
      if (!result.ok) {
        showTransientToast(result.error || '删除失败，请重试');
        return;
      }
      if (replyQuote?.msgUid === deleteUid) handleSetReplyQuote(null);
    } catch {
      showTransientToast('删除失败，请重试');
    } finally {
      setDeleting(false);
      setDeleteTarget(null);
    }
  }

  // Tapping another member's avatar in group chat starts 1v1 DM with canonical agentId and pushes DM route (M-P1-5).
  const handleAvatarTap = useCallback(
    (message: GroupMessage) => {
      if (!isGroupChannel || message.senderType === 'user' || message.senderType === 'system') {
        return;
      }
      const isOwner = message.senderType === 'owner' || message.taskId === COORDINATOR_TASK_ID;
      const toNodeId = normalizePeerId(message.nodeId, selfPeerId);
      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId: toNodeId,
          agentId: message.agentId,
          taskId: isOwner ? COORDINATOR_TASK_ID : message.taskId,
          sessionId: message.sessionId,
        },
        agentAvatarIndex,
      );
      const toAgentId = authMeta?.id ?? message.agentId?.trim() ?? undefined;
      const toTaskId = isOwner ? COORDINATOR_TASK_ID : (message.taskId?.trim() || toAgentId || '');
      if (!toTaskId && !toAgentId) return;

      void startDmChannel({
        ...(toTaskId ? { toTaskId } : {}),
        toNodeId,
        ...(toAgentId ? { toAgentId } : {}),
        ...(message.sessionId ? { toSessionId: message.sessionId } : {}),
      })
        .then((dmChannel) => {
          if (dmChannel?.id) {
            onStartDmChannel?.(dmChannel.id);
          } else {
            showTransientToast('发起私聊失败，请稍后重试');
          }
        })
        .catch(() => {
          showTransientToast('发起私聊失败，请稍后重试');
        });
    },
    [agentAvatarIndex, isGroupChannel, onStartDmChannel, selfPeerId, showTransientToast, startDmChannel],
  );

  const handleSend = useCallback(
    async (payload: { content: string; mentions: string[]; artifacts?: string[] }): Promise<boolean> => {
      const sent = await sendMessage(
        payload.content,
        payload.mentions,
        channelId,
        payload.artifacts,
      );
      if (!sent) return false;
      if (draftsCtx) {
        draftsCtx.clearChannelDraft(channelId, { revokeObjectUrls: true });
      } else {
        setLocalDraftText('');
        setLocalDraftMentions([]);
        setLocalPendingImages([]);
        setLocalReplyQuote(null);
      }
      if (isHistoryBrowseMode) {
        exitHistoryBrowse?.();
      }
      window.requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (container) {
          container.scrollTop = container.scrollHeight;
        }
      });
      return true;
    },
    [channelId, draftsCtx, exitHistoryBrowse, isHistoryBrowseMode, sendMessage],
  );

  const handleScroll = useCallback(() => {
    setActionBarState(null);
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setScrolledAwayChannelId(distanceFromBottom >= 80 ? channelId : null);

    if (el.scrollTop < 60 && effectiveHasMore && !effectiveIsLoadingOlder) {
      pendingPrependAnchorRef.current = {
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
      };
      if (isHistoryBrowseMode) {
        void loadHistoryBrowseBefore?.();
      } else {
        void loadOlderMessages(channelId);
      }
    }
    if (
      isHistoryBrowseMode
      && historyBrowse?.hasMoreAfter
      && !historyBrowse.isLoadingAfter
      && distanceFromBottom < 60
    ) {
      void loadHistoryBrowseAfter?.();
    }
  }, [
    channelId,
    effectiveHasMore,
    effectiveIsLoadingOlder,
    historyBrowse,
    isHistoryBrowseMode,
    loadHistoryBrowseAfter,
    loadHistoryBrowseBefore,
    loadOlderMessages,
  ]);

  const handleJumpToLatest = useCallback(() => {
    pendingPrependAnchorRef.current = null;
    if (isHistoryBrowseMode) {
      exitHistoryBrowse?.();
    }
    setFlashingState(null);
    setScrolledAwayChannelId(null);
    window.requestAnimationFrame(() => {
      const el = scrollContainerRef.current;
      if (el) {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      }
    });
  }, [exitHistoryBrowse, isHistoryBrowseMode]);

  const activeSendNotice =
    sendNotice && sendNotice.channelId === channelId ? sendNotice : null;

  return (
    <div
      data-testid="mobile-conversation-view"
      className="relative flex h-full w-full flex-col overflow-hidden bg-[#F4F5F7] text-[#111827] dark:bg-[#0D0F14] dark:text-[#F3F4F6]"
    >
      {/* Single clean 48px + safe-area topbar */}
      <header
        data-testid="mobile-conversation-topbar"
        className="shrink-0 bg-[#FFFFFF] dark:bg-[#171B24]"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        <div className="flex h-12 items-center justify-between px-1">
          <button
            type="button"
            data-testid="mobile-conversation-back"
            aria-label="返回"
            onClick={onBack}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#111827] active:bg-black/[0.06] dark:text-[#F3F4F6] dark:active:bg-white/[0.08]"
          >
            <ChevronLeft className="h-6 w-6" />
          </button>

          <div className="flex min-w-0 flex-1 flex-col items-center justify-center px-2">
            <h1
              data-testid="mobile-conversation-title"
              className="max-w-full truncate text-[16px] font-semibold leading-tight tracking-tight"
            >
              {channelDisplay.title}
            </h1>
            {!readOnlyReason && idleSubtitle ? (
              <div
                data-testid="mobile-conversation-idle-subtitle"
                className="max-w-full truncate text-[11px] leading-tight text-[#7C8598]"
              >
                {idleSubtitle}
              </div>
            ) : null}
          </div>

          <button
            type="button"
            data-testid="mobile-conversation-info-btn"
            aria-label="聊天信息"
            onClick={() => onOpenInfo(channelId)}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#111827] active:bg-black/[0.06] dark:text-[#F3F4F6] dark:active:bg-white/[0.08]"
          >
            <MoreHorizontal className="h-5 w-5" />
          </button>
        </div>
      </header>

      {/* Non-blocking send notice */}
      {activeSendNotice && (
        <div
          data-testid="mobile-send-notice"
          className="flex shrink-0 items-center justify-between bg-amber-500/15 px-4 py-1.5 text-[12px] text-amber-700 dark:text-amber-300"
        >
          <span className="min-w-0 flex-1 truncate">{activeSendNotice.message}</span>
          <button
            type="button"
            onClick={clearSendNotice}
            aria-label="关闭提示" className="ml-2 flex h-9 w-9 shrink-0 items-center justify-center"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* Message stream */}
      <div
        ref={scrollContainerRef}
        data-testid="mobile-conversation-messages"
        data-mobile-gallery=""
        data-media-channel={channelId}
        onScroll={handleScroll}
        onPointerDown={() => {
          if (activeActionMsgUid !== null) {
            setActionBarState(null);
          }
          if (mentionPickerOpen) {
            composerRef.current?.dismissMentionPicker();
          }
        }}
        className="relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3.5 py-3"
      >
        {effectiveIsLoadingOlder && (
          <div className="flex items-center justify-center py-2 text-[12px] text-[#7C8598]">
            <PixelBusyMatrix className="mr-1.5 h-3.5 w-3.5" />
            <span>加载更早消息…</span>
          </div>
        )}

        {isLoading && displayedMessages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-[#7C8598]">
            <PixelBusyMatrix className="h-5 w-5" />
            <span>加载消息中…</span>
          </div>
        ) : displayedMessages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center text-[13px] text-[#7C8598]">
            <span>暂无消息</span>
          </div>
        ) : (
          <div className="flex flex-col pb-2">
            {displayedMessages.map((msg, index) => {
              const prevMsg = index > 0 ? displayedMessages[index - 1] : null;
              const showDivider = shouldShowTimestampDivider(prevMsg?.createdAt, msg.createdAt);
              const grouped = !showDivider && shouldMergeConsecutiveMessages(prevMsg, msg);
              const msgNodeId = normalizePeerId(msg.nodeId, selfPeerId);
              const isOwner = msg.senderType === 'owner' || msg.taskId === COORDINATOR_TASK_ID;
              const ownerLabel =
                isOwner && msg.sessionId
                  ? (ownerSessionLabelById.get(`${msgNodeId}:${msg.sessionId}`)
                    ?? ownerSessionLabelById.get(msg.sessionId)
                    ?? null)
                  : null;
              const participantFallback =
                (msg.sessionId
                  ? participantNameLookup.bySession.get(`${msgNodeId}:${msg.sessionId.toLowerCase()}`)
                  : null)
                ?? participantNameLookup.byTask.get(
                  `${msgNodeId}:${isOwner ? COORDINATOR_TASK_ID : (msg.taskId ?? '')}`,
                )
                ?? null;
              const senderAvatarPokemonId =
                (msg.sessionId
                  ? memberAvatarIdByKey.get(`${msgNodeId}:${msg.taskId}:${msg.sessionId}`)
                  : undefined)
                ?? memberAvatarIdByKey.get(`${msgNodeId}:${msg.taskId}`)
                ?? null;

              return (
                <div key={msg.msgUid || `${msg.sortKey}-${index}`}>
                  {showDivider && (
                    <div
                      data-testid={`mobile-time-divider-${msg.msgUid}`}
                      className="my-3 flex justify-center"
                    >
                      <span className="text-[11px] font-medium text-[#8E96A4] dark:text-[#6B7280]">
                        {formatMobileTimeDivider(msg.createdAt)}
                      </span>
                    </div>
                  )}

                  <MobileMessageBubble
                    message={msg}
                    channelId={channelId}
                    isGroupChannel={isGroupChannel}
                    grouped={grouped}
                    highlighted={flashingMsgUid === msg.msgUid}
                    actionBarOpen={activeActionMsgUid === msg.msgUid}
                    agentAvatarIndex={agentAvatarIndex}
                    participantNameFallback={participantFallback}
                    ownerSessionLabel={ownerLabel}
                    senderAvatarPokemonId={senderAvatarPokemonId}
                    mentionContext={mentionContext}
                    blobSyncVersion={blobSyncVersion}
                    selfPeerId={selfPeerId}
                    onOpenActionBar={setActiveActionMsgUid}
                    onCloseActionBar={() => setActionBarState(null)}
                    onCopyMessage={handleCopyMessage}
                    onQuoteMessage={handleSetReplyQuote}
                    onDeleteMessage={deleteMessage && !readOnlyReason ? requestDelete : undefined}
                    onPreviewImage={openGallery}
                    onOpenFile={onOpenFile}
                    onAvatarTap={handleAvatarTap}
                  />
                </div>
              );
            })}
          </div>
        )}

        {/* Floating return-to-latest button (history browse mode or scrolled far up) */}
        {(isHistoryBrowseMode || !isNearBottom) && (
          <div className="sticky bottom-2 z-20 flex justify-end pr-1">
            <button
              type="button"
              data-testid="mobile-jump-to-latest"
              onClick={handleJumpToLatest}
              className="friday-gba-card inline-flex min-h-[44px] items-center gap-1.5 bg-[#FFFFFF] px-3.5 py-1.5 text-[13px] font-medium text-[#2563EB] shadow-lg active:scale-95 dark:bg-[#1D222E] dark:text-[#60A5FA]"
            >
              <ArrowDown className="h-4 w-4" />
              <span>回到底部</span>
            </button>
          </div>
        )}
      </div>

      {/* Transient toast (copy / DM failure feedback) */}
      {transientToast && (
        <div
          role="status"
          data-testid="mobile-copy-toast"
          className="pointer-events-none fixed left-1/2 top-20 z-50 -translate-x-1/2 rounded-full bg-[#242B3A]/95 px-4 py-1.5 text-[13px] font-medium text-white shadow-lg"
        >
          {transientToast}
        </div>
      )}

      {/* Minimalist bottom composer (NO busy banner above it) */}
      <MobileComposer
        ref={composerRef}
        channel={channel}
        isGroupChannel={isGroupChannel}
        members={members}
        unassignedTasks={unassignedTasks}
        memberNodes={mergedNodeStatuses}
        agentAvatarIndex={agentAvatarIndex}
        isSending={isSending}
        busyActors={busyActors}
        readOnlyReason={readOnlyReason}
        draftText={draftText}
        draftMentions={draftMentions}
        onPreviewImage={openGallery}
        pendingImages={pendingImages}
        replyQuote={replyQuote}
        onDraftTextChange={handleDraftTextChange}
        onDraftMentionsChange={handleDraftMentionsChange}
        onPendingImagesChange={handlePendingImagesChange}
        onClearReplyQuote={() => handleSetReplyQuote(null)}
        onMentionPickerOpenChange={setMentionPickerOpen}
        onSend={handleSend}
      />

      {deleteUid && (
        <ConfirmDialog
          open
          testId="mobile-delete-message"
          title="删除这条消息？"
          description="删除后无法恢复。"
          confirmLabel="删除"
          danger
          loading={deleting}
          disabled={!!readOnlyReason || !deleteMessage}
          onOpenChange={(open) => { if (!open && !deleting) setDeleteTarget(null); }}
          onConfirm={confirmDelete}
        />
      )}

      {gallery && (
        <ImageLightboxModal
          items={gallery.items}
          initialIndex={gallery.initialIndex}
          onClose={closeGallery}
        />
      )}
    </div>
  );
});

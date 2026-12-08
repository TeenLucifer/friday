import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import {
  AlertCircle,
  ArrowDown,
  Eye,
  FileText,
  Folder,
  PanelLeft,
  WifiOff,
} from 'lucide-react';

import {
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  mergeRoutingNodes,
  resolveArtifactNodeId,
  resolveMessageArtifactTarget,
} from '@/modules/group-chat/artifactRouting';
import {
  formatOwnerDisplayName,
  isArchivedProjectChannel,
  isProjectGroupChannel,
  resolveBusyChannelByMember,
  resolveChannelDisplay,
  resolveProjectChannelBadgeSeed,
  resolveProjectChannelTarget,
} from '@/modules/group-chat/channelDisplay';
import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_MAX_COUNT,
  extractImageFilesFromTransfer,
} from '@/modules/group-chat/chatImageAssets';
import {
  EMPTY_CHANNEL_DRAFT,
  GROUP_MAIN_CHANNEL_ID,
  useGroupChat,
  useGroupChatDrafts,
  type PendingChatImage,
} from '@/modules/group-chat/context/GroupChatContext';
import {
  GroupChannelAvatar,
  ProjectAvatar,
  readAvatarPokemonId,
  readChannelAvatar,
} from '@/modules/group-chat/GroupChatAvatar';
import { PokemonAvatarPickerModal } from '@/modules/group-chat/PokemonAvatarPickerModal';
import {
  GroupChatComposerCornerBrackets,
  GroupChatComposerNameplate,
} from '@/modules/group-chat/GroupChatComposer';
import {
  ImageLightboxModal,
  PixelAtIcon,
  PixelBusyMatrix,
  PixelChevronsLeftIcon,
  PixelCloseIcon,
  PixelDinoMark,
  PixelImageIcon,
  PixelPinIcon,
  PixelPinOffIcon,
  PixelSendIcon,
  PixelTerminalIcon,
} from '@/shared/ui';
import { GroupChatChannelSidebar } from '@/modules/group-chat/GroupChatChannelSidebar';
import { GroupChatMembersSidebar } from '@/modules/group-chat/GroupChatMembersSidebar';
import {
  buildMentionCandidates,
  filterMentionCandidates,
  findActiveMentionQuery,
  formatMentionDisplayName,
  GroupChatMentionMenu,
  type ActiveMentionQuery,
  type MentionCandidate,
} from '@/modules/group-chat/GroupChatMentionMenu';
import { groupSessionMembersByTask, type SessionMemberItem } from '@/modules/group-chat/taskMemberAggregation';
import { GroupChatMessageCard, type OpenMessageTerminalTarget } from '@/modules/group-chat/GroupChatMessageCard';
import { usePinnedDmChannels } from '@/modules/group-chat/pinnedChannelsStore';
import { FeishuChannelSyncButton } from '@/modules/im-bridge';
import { useNodes } from '@/modules/nodes';
import { SessionInlineRenameControl, TaskContextQuickActions, useTasks } from '@/modules/tasks';
import { api, authenticatedFetch, readApiErrorMessage } from '@/shared/api';
import { isRemoteNodeId, LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import type { GroupMessage, LLMProvider } from '@/shared/types';

function toSupportedProvider(provider?: string | null): LLMProvider {
  if (provider === 'codex' || provider === 'agy' || provider === 'claude' || provider === 'cursor') {
    return provider;
  }
  return 'claude';
}

const BOTTOM_THRESHOLD_PX = 48;
const AWAY_FROM_BOTTOM_THRESHOLD_PX = 240;
const TOP_AUTOLOAD_THRESHOLD_PX = 80;
const TOP_AUTOLOAD_COOLDOWN_MS = 150;
const ALL_HISTORY_HINT_MIN_COUNT = 10;
const CONSECUTIVE_GROUP_WINDOW_MS = 3 * 60 * 1_000;
const TIME_DIVIDER_GAP_MS = 5 * 60 * 1_000;

export const GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY = 'friday.groupChat.membersSidebarCollapsed';

function readStoredMembersSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeStoredMembersSidebarCollapsed(collapsed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (collapsed) {
      window.localStorage.setItem(GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY, 'true');
    } else {
      window.localStorage.removeItem(GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-browsing errors.
  }
}

type PendingScrollAnchor = {
  channelId: string;
  prevScrollHeight: number;
  prevScrollTop: number;
  prevFirstId: number | null;
};

export type GroupChatPanelProps = {
  /** Whether the hosting Dockview tab is currently visible/active (controls auto-scroll & read clearing). */
  isActive?: boolean;
};

function formatTimeDivider(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const sameDay =
    date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return time;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

function isSameSender(prev: GroupMessage, curr: GroupMessage): boolean {
  if (prev.senderType === 'system' || curr.senderType === 'system') return false;
  if (prev.kind === 'system_fallback' || curr.kind === 'system_fallback') return false;
  return (
    prev.senderType === curr.senderType
    && prev.nodeId === curr.nodeId
    && (prev.taskId ?? '') === (curr.taskId ?? '')
    && (prev.sessionId ?? '') === (curr.sessionId ?? '')
    && prev.senderName === curr.senderName
  );
}

/** Rendered inside the Dockview `groupChat` tab as a 3-column Feishu/Linear-style desktop IM workspace. */
export const GroupChatPanel = memo(function GroupChatPanel({ isActive }: GroupChatPanelProps) {
  const {
    isOpen,
    channels,
    activeChannelId,
    activeChannel,
    messagesByChannel,
    messages,
    hasMore,
    isLoading,
    isLoadingMembers,
    isLoadingOlder,
    isSending,
    error,
    connectionStatus,
    members,
    unassignedTasks,
    memberNodes,
    agentAvatarIndex,
    selectChannel,
    startDmChannel,
    refreshChannels,
    refreshMembers,
    loadOlderMessages,
    sendMessage,
    markRead,
  } = useGroupChat();
  const {
    draftsByChannel,
    setChannelDraftText,
    setChannelDraftImages,
    clearChannelDraft,
  } = useGroupChatDrafts();
  const { nodes: workbenchNodes } = useNodes();
  const {
    tasks,
    localFridayTask,
    availableRepos,
    getNodeSnapshot,
    setFocusedTask,
    workspaceActions,
    activeRepoDrawer,
    toggleRepoDrawer,
  } = useTasks();

  const routingNodes = useMemo(
    () => mergeRoutingNodes(workbenchNodes, memberNodes),
    [memberNodes, workbenchNodes],
  );
  const localWorkbenchRoot = getNodeSnapshot?.(LOCAL_NODE_ID)?.workbenchRoot;

  const getNodeTasksAndRepos = useCallback(
    (nodeId: string) => {
      const normalized = normalizeNodeId(nodeId);
      const snapshot = getNodeSnapshot?.(normalized);
      if (snapshot && (snapshot.tasks.length > 0 || snapshot.availableRepos.length > 0)) {
        return {
          tasks: snapshot.tasks,
          availableRepos: snapshot.availableRepos,
        };
      }
      if (normalized === LOCAL_NODE_ID) {
        return { tasks, availableRepos };
      }
      return { tasks: [], availableRepos: [] };
    },
    [availableRepos, getNodeSnapshot, tasks],
  );

  const effectiveActive = isActive ?? isOpen;

  // Mobile-only slide-over channel drawer (desktop hosts GroupChatChannelSidebar inside the main left sidebar).
  const [mobileChannelsOpen, setMobileChannelsOpen] = useState(false);
  // Controls the universal avatar picker modal when clicking the project group header avatar.
  const [projectAvatarPickerOpen, setProjectAvatarPickerOpen] = useState(false);
  // Active channel's isolated composer draft (text + pending images) hosted in GroupChatContext.
  const activeDraftEntry = draftsByChannel[activeChannelId] ?? EMPTY_CHANNEL_DRAFT;
  const draft = activeDraftEntry.text;
  const pendingImages = activeDraftEntry.pendingImages;
  // Channel-scoped transient states auto-reset synchronously when switching activeChannelId.
  const [previewPendingImageState, setPreviewPendingImageState] = useState<{
    channelId: string;
    src: string;
    filename: string;
  } | null>(null);
  const previewPendingImage = previewPendingImageState?.channelId === activeChannelId
    ? previewPendingImageState
    : null;
  const [uploadErrorState, setUploadErrorState] = useState<{
    channelId: string;
    message: string;
  } | null>(null);
  const uploadError = uploadErrorState?.channelId === activeChannelId
    ? uploadErrorState.message
    : null;
  // Highlights the floating composer card while dragging image files over it.
  const [isDraggingImages, setIsDraggingImages] = useState(false);
  // Active `@query` trigger detected at current textarea caret (scoped to current channel).
  const [activeMentionState, setActiveMentionState] = useState<{
    channelId: string;
    mention: ActiveMentionQuery;
  } | null>(null);
  const activeMention = activeMentionState?.channelId === activeChannelId
    ? activeMentionState.mention
    : null;
  // Keyboard-highlighted index inside the floating @mention menu.
  const [mentionIndex, setMentionIndex] = useState(0);
  // Shows the floating jump-to-bottom pill when the user scrolls up past one viewport.
  const [isAwayFromBottom, setIsAwayFromBottom] = useState(false);
  // Counts newly arrived messages in the active channel while the user is reading older history.
  const [pendingNewCount, setPendingNewCount] = useState(0);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const messageListInnerRef = useRef<HTMLDivElement | null>(null);
  const topSentinelRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeChannelIdRef = useRef<string>(activeChannelId);
  const draftsByChannelRef = useRef(draftsByChannel);
  const isAtBottomRef = useRef(true);
  const hasUserScrolledRef = useRef(false);
  const isProgrammaticScrollRef = useRef(false);
  const programmaticScrollFrameRef = useRef<number | null>(null);
  const lastProgrammaticScrollTopRef = useRef<number | null>(null);
  const lastAutoLoadAtRef = useRef(0);
  const pendingAnchorRef = useRef<PendingScrollAnchor | null>(null);
  const prevTailRef = useRef<{ channelId: string; latestId: number }>({
    channelId: activeChannelId,
    latestId: 0,
  });
  const isSmoothScrollingBottomRef = useRef(false);
  const smoothScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isComposingRef = useRef(false);
  const lastMarkedByChannelRef = useRef<Record<string, number>>({});
  const selectedMentionsByChannelRef = useRef<
    Record<string, Array<{ displayToken: string; mentionTarget: string }>>
  >({});

  useEffect(() => {
    activeChannelIdRef.current = activeChannelId;
  }, [activeChannelId]);

  useEffect(() => {
    draftsByChannelRef.current = draftsByChannel;
  }, [draftsByChannel]);

  const setActiveMention = useCallback(
    (mention: ActiveMentionQuery | null) => {
      setActiveMentionState(mention ? { channelId: activeChannelIdRef.current, mention } : null);
    },
    [],
  );

  const setUploadError = useCallback((message: string | null, channelId?: string) => {
    const targetId = channelId ?? activeChannelIdRef.current;
    setUploadErrorState(message ? { channelId: targetId, message } : null);
  }, []);

  useEffect(
    () => () => {
      if (smoothScrollTimerRef.current) {
        clearTimeout(smoothScrollTimerRef.current);
        smoothScrollTimerRef.current = null;
      }
      if (programmaticScrollFrameRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(programmaticScrollFrameRef.current);
        programmaticScrollFrameRef.current = null;
      }
    },
    [],
  );

  const { isPinned: isChannelPinned, togglePin: toggleChannelPin } = usePinnedDmChannels();
  const [membersSidebarCollapsed, setMembersSidebarCollapsed] = useState<boolean>(
    readStoredMembersSidebarCollapsed,
  );
  const handleToggleMembersSidebar = useCallback(() => {
    setMembersSidebarCollapsed((prev) => {
      const next = !prev;
      writeStoredMembersSidebarCollapsed(next);
      return next;
    });
  }, []);
  const handleCollapseMembersSidebar = useCallback(() => {
    setMembersSidebarCollapsed(true);
    writeStoredMembersSidebarCollapsed(true);
  }, []);
  const isProjectGroup = isProjectGroupChannel(activeChannel);
  const isArchivedProjectGroup = isArchivedProjectChannel(activeChannel);
  const isGroupChannel =
    isProjectGroup || activeChannelId === GROUP_MAIN_CHANNEL_ID || activeChannel.kind === 'group';
  const isMainGroup = isGroupChannel && !isProjectGroup;
  const isActiveDmPinned = !isGroupChannel && isChannelPinned(activeChannelId);
  const membersSidebarOpen = isGroupChannel && !membersSidebarCollapsed;

  const onlineMemberCount = useMemo(
    () => groupSessionMembersByTask(members, unassignedTasks).onlineSessionCount,
    [members, unassignedTasks],
  );

  const allMentionCandidates = useMemo(
    () =>
      buildMentionCandidates({
        activeChannel,
        members,
        unassignedTasks,
        agentAvatarIndex,
      }),
    [activeChannel, agentAvatarIndex, members, unassignedTasks],
  );

  const visibleMentionCandidates = useMemo(
    () => (activeMention ? filterMentionCandidates(allMentionCandidates, activeMention.query) : []),
    [activeMention, allMentionCandidates],
  );

  const mentionMenuOpen = Boolean(activeMention && visibleMentionCandidates.length > 0);
  const safeMentionIndex = mentionMenuOpen
    ? Math.min(mentionIndex, visibleMentionCandidates.length - 1)
    : 0;

  const latestMessageId = messages[messages.length - 1]?.id ?? 0;
  const activeChannelUnread = activeChannel.unreadCount ?? 0;

  const markProgrammaticScroll = useCallback((el: HTMLDivElement) => {
    isProgrammaticScrollRef.current = true;
    lastProgrammaticScrollTopRef.current = el.scrollTop;
    if (programmaticScrollFrameRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(programmaticScrollFrameRef.current);
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      programmaticScrollFrameRef.current = window.requestAnimationFrame(() => {
        programmaticScrollFrameRef.current = null;
        isProgrammaticScrollRef.current = false;
      });
    } else {
      isProgrammaticScrollRef.current = false;
    }
  }, []);

  const scrollToBottom = useCallback((behavior: 'auto' | 'smooth' = 'auto') => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (smoothScrollTimerRef.current) {
      clearTimeout(smoothScrollTimerRef.current);
      smoothScrollTimerRef.current = null;
    }
    if (behavior === 'smooth' && typeof el.scrollTo === 'function') {
      isSmoothScrollingBottomRef.current = true;
      smoothScrollTimerRef.current = setTimeout(() => {
        isSmoothScrollingBottomRef.current = false;
        smoothScrollTimerRef.current = null;
      }, 450);
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      markProgrammaticScroll(el);
    } else {
      isSmoothScrollingBottomRef.current = false;
      el.scrollTop = el.scrollHeight;
      markProgrammaticScroll(el);
    }
    isAtBottomRef.current = true;
    setIsAwayFromBottom(false);
    setPendingNewCount(0);
  }, [markProgrammaticScroll]);

  const maybeMarkLatestRead = useCallback(() => {
    if (!effectiveActive || latestMessageId <= 0) return;
    const prevMarked = lastMarkedByChannelRef.current[activeChannelId] ?? 0;
    if (activeChannelUnread <= 0 && prevMarked >= latestMessageId) return;
    lastMarkedByChannelRef.current[activeChannelId] = latestMessageId;
    void markRead(latestMessageId, activeChannelId);
  }, [activeChannelId, activeChannelUnread, effectiveActive, latestMessageId, markRead]);

  const triggerLoadOlder = useCallback(() => {
    if (!hasMore || isLoadingOlder || isLoading || messages.length === 0) return;
    const now = Date.now();
    if (now - lastAutoLoadAtRef.current < TOP_AUTOLOAD_COOLDOWN_MS) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    lastAutoLoadAtRef.current = now;
    pendingAnchorRef.current = {
      channelId: activeChannelId,
      prevScrollHeight: el.scrollHeight,
      prevScrollTop: el.scrollTop,
      prevFirstId: messages[0]?.id ?? null,
    };
    void loadOlderMessages(activeChannelId);
  }, [activeChannelId, hasMore, isLoading, isLoadingOlder, loadOlderMessages, messages]);

  // Preserve exact reading viewport position right after older messages prepend into the DOM.
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    const el = scrollContainerRef.current;
    if (!anchor || !el) return;
    if (anchor.channelId !== activeChannelId) {
      pendingAnchorRef.current = null;
      return;
    }
    const currentFirstId = messages[0]?.id ?? null;
    if (currentFirstId !== null && anchor.prevFirstId !== null && currentFirstId < anchor.prevFirstId) {
      const heightDelta = el.scrollHeight - anchor.prevScrollHeight;
      el.scrollTop = anchor.prevScrollTop + Math.max(0, heightDelta);
      markProgrammaticScroll(el);
      pendingAnchorRef.current = null;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      isAtBottomRef.current = distanceFromBottom <= BOTTOM_THRESHOLD_PX;
      setIsAwayFromBottom(distanceFromBottom > AWAY_FROM_BOTTOM_THRESHOLD_PX);
      return;
    }
    if (!isLoadingOlder) {
      pendingAnchorRef.current = null;
    }
  }, [activeChannelId, isLoadingOlder, markProgrammaticScroll, messages]);

  // Keep viewport tightly anchored to the bottom before paint on channel switch, tab activation, and async page load finish.
  useLayoutEffect(() => {
    if (!effectiveActive) return;
    if (pendingAnchorRef.current) return;
    if (!isAtBottomRef.current || hasUserScrolledRef.current) return;
    scrollToBottom('auto');
  }, [activeChannelId, effectiveActive, isLoading, messages.length, scrollToBottom]);

  // Keep viewport glued to the bottom when async images or collapsible Markdown blocks grow inner height while still anchored.
  useEffect(() => {
    if (!effectiveActive || typeof ResizeObserver !== 'function') return undefined;
    const inner = messageListInnerRef.current;
    if (!inner) return undefined;
    const observer = new ResizeObserver(() => {
      if (pendingAnchorRef.current) return;
      if (!isAtBottomRef.current || hasUserScrolledRef.current) return;
      scrollToBottom('auto');
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, [activeChannelId, effectiveActive, scrollToBottom]);

  // Auto-load older messages when the top sentinel enters view after the user has actively scrolled.
  useEffect(() => {
    if (typeof IntersectionObserver !== 'function') return undefined;
    const root = scrollContainerRef.current;
    const sentinel = topSentinelRef.current;
    if (!root || !sentinel || !hasMore || isLoadingOlder || isLoading || messages.length === 0) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!hasUserScrolledRef.current || isProgrammaticScrollRef.current) return;
        if (entries.some((entry) => entry.isIntersecting)) {
          triggerLoadOlder();
        }
      },
      {
        root,
        rootMargin: `${TOP_AUTOLOAD_THRESHOLD_PX}px 0px 0px 0px`,
        threshold: 0,
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, isLoading, isLoadingOlder, messages.length, triggerLoadOlder]);

  // Reset scroll anchor to latest message when switching channels or activating the chat tab.
  useLayoutEffect(() => {
    if (!effectiveActive) return;
    pendingAnchorRef.current = null;
    hasUserScrolledRef.current = false;
    isAtBottomRef.current = true;
    prevTailRef.current = { channelId: activeChannelId, latestId: latestMessageId };
    scrollToBottom('auto');
    if (latestMessageId > 0) {
      maybeMarkLatestRead();
    }
    // Intentionally scoped to channel switch / tab activation so incoming messages never hijack history scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChannelId, effectiveActive]);

  // Handle newly arriving messages: follow bottom when anchored, or increment floating badge when reading history.
  useEffect(() => {
    const prev = prevTailRef.current;
    if (prev.channelId !== activeChannelId) {
      prevTailRef.current = { channelId: activeChannelId, latestId: latestMessageId };
      if (effectiveActive && isAtBottomRef.current) {
        scrollToBottom('auto');
        maybeMarkLatestRead();
      }
      return;
    }

    if (latestMessageId > prev.latestId) {
      const previousLatestId = prev.latestId;
      prevTailRef.current = { channelId: activeChannelId, latestId: latestMessageId };
      if (isAtBottomRef.current || previousLatestId === 0) {
        if (effectiveActive) {
          scrollToBottom('auto');
          maybeMarkLatestRead();
        }
      } else {
        const addedCount = Math.max(1, messages.filter((msg) => msg.id > previousLatestId).length);
        setPendingNewCount((count) => count + addedCount);
      }
      return;
    }

    if (effectiveActive && isAtBottomRef.current && latestMessageId > 0 && activeChannelUnread > 0) {
      maybeMarkLatestRead();
    }
  }, [activeChannelId, activeChannelUnread, effectiveActive, latestMessageId, maybeMarkLatestRead, messages, scrollToBottom]);

  // Auto-grow composer textarea height comfortably from 88px up to 220px.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(220, Math.max(88, el.scrollHeight))}px`;
  }, [draft]);

  const handleSelectChannel = useCallback(
    (channelId: string) => {
      setActiveMentionState(null);
      setUploadErrorState(null);
      setIsAwayFromBottom(false);
      setPendingNewCount(0);
      setMobileChannelsOpen(false);
      setProjectAvatarPickerOpen(false);
      pendingAnchorRef.current = null;
      hasUserScrolledRef.current = false;
      selectChannel(channelId);
    },
    [selectChannel],
  );

  const handleJumpToBottom = useCallback(() => {
    hasUserScrolledRef.current = false;
    scrollToBottom('smooth');
    maybeMarkLatestRead();
  }, [maybeMarkLatestRead, scrollToBottom]);

  const markUserScrollIntent = useCallback(() => {
    isProgrammaticScrollRef.current = false;
    hasUserScrolledRef.current = true;
  }, []);

  const handleMessageListPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      if (
        target
        && typeof target.closest === 'function'
        && target.closest('button, a, img, input, textarea, [role="button"]')
      ) {
        return;
      }
      markUserScrollIntent();
    },
    [markUserScrollIntent],
  );

  const handleMessageListKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.key === 'PageUp'
      || event.key === 'PageDown'
      || event.key === 'Home'
      || event.key === 'End'
      || event.key === 'ArrowUp'
      || event.key === 'ArrowDown'
      || event.key === ' '
    ) {
      markUserScrollIntent();
    }
  }, [markUserScrollIntent]);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= BOTTOM_THRESHOLD_PX;
    const matchesProgrammaticTop =
      lastProgrammaticScrollTopRef.current !== null
      && Math.abs(el.scrollTop - lastProgrammaticScrollTopRef.current) <= 2;

    if (isSmoothScrollingBottomRef.current) {
      if (nearBottom) {
        isSmoothScrollingBottomRef.current = false;
        if (smoothScrollTimerRef.current) {
          clearTimeout(smoothScrollTimerRef.current);
          smoothScrollTimerRef.current = null;
        }
        hasUserScrolledRef.current = false;
        isAtBottomRef.current = true;
        setIsAwayFromBottom(false);
        setPendingNewCount(0);
        maybeMarkLatestRead();
      }
      return;
    }

    // Ignore scroll events triggered by our own programmatic scrollToBottom / prepend-anchoring
    // or layout growth while scrollTop has not moved away from our programmatic anchor.
    if (!hasUserScrolledRef.current && matchesProgrammaticTop) {
      if (isAtBottomRef.current && !nearBottom) {
        scrollToBottom('auto');
      }
      return;
    }

    // User moved scrollTop away from our programmatic anchor (e.g. scrollbar drag or gesture).
    hasUserScrolledRef.current = true;
    isProgrammaticScrollRef.current = false;
    isAtBottomRef.current = nearBottom;
    setIsAwayFromBottom(distanceFromBottom > AWAY_FROM_BOTTOM_THRESHOLD_PX);
    if (nearBottom) {
      hasUserScrolledRef.current = false;
      setPendingNewCount(0);
      maybeMarkLatestRead();
    }
    if (hasUserScrolledRef.current && el.scrollTop <= TOP_AUTOLOAD_THRESHOLD_PX) {
      triggerLoadOlder();
    }
  }, [maybeMarkLatestRead, scrollToBottom, triggerLoadOlder]);

  const handleOpenArtifact = useCallback(
    (artifactPath: string, nodeId?: string) => {
      const normalized = resolveArtifactNodeId(artifactPath, nodeId, routingNodes, {
        localWorkbenchRoot,
      });
      workspaceActions.openTaskFile(artifactPath, normalized);
    },
    [localWorkbenchRoot, routingNodes, workspaceActions],
  );

  const handleFocusTask = useCallback(
    (taskId: string, nodeId?: string) => {
      setFocusedTask(taskId, normalizeNodeId(nodeId));
    },
    [setFocusedTask],
  );

  const handleOpenMemberTerminal = useCallback(
    (session: SessionMemberItem) => {
      const targetNodeId = session.taskId === '_friday' ? LOCAL_NODE_ID : normalizeNodeId(session.nodeId);
      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId: targetNodeId,
          agentId: session.agentId,
          taskId: session.taskId,
          sessionId: session.sessionId,
        },
        agentAvatarIndex,
      );
      const nodeSnapshot = getNodeTasksAndRepos(targetNodeId);
      const matchedTask = nodeSnapshot.tasks.find((t) => t.id === session.taskId);
      const resolvedSessionId = session.sessionId?.trim() || authMeta?.sessionId?.trim() || null;
      const matchedTaskSession = resolvedSessionId
        ? matchedTask?.sessions.find((s) => s.id === resolvedSessionId)
        : undefined;
      const resolvedProvider = session.provider || authMeta?.provider || matchedTaskSession?.provider || null;
      const resolvedRepo = session.repos[0] || matchedTask?.repos?.[0];
      const resolvedLabel = session.displayName || authMeta?.name?.trim() || session.taskTitle;

      if (resolvedSessionId) {
        workspaceActions.openTaskSession(
          {
            provider: toSupportedProvider(resolvedProvider),
            id: resolvedSessionId,
            label: resolvedLabel,
          },
          resolvedRepo,
          session.taskId,
          targetNodeId,
        );
        return;
      }
      setFocusedTask(session.taskId, targetNodeId);
    },
    [agentAvatarIndex, getNodeTasksAndRepos, setFocusedTask, workspaceActions],
  );

  const handleOpenMessageTerminal = useCallback(
    (target: OpenMessageTerminalTarget) => {
      const targetTaskId = target.taskId?.trim();
      if (!targetTaskId) return;
      const targetNodeId = targetTaskId === '_friday' ? LOCAL_NODE_ID : normalizeNodeId(target.nodeId);
      const requestedSessionId = target.sessionId?.trim() || null;

      // Match live member metadata first so we pick the exact provider, repo, and label.
      const matchedMember = requestedSessionId
        ? (
            members.find(
              (m) =>
                normalizeNodeId(m.nodeId) === targetNodeId
                && m.taskId === targetTaskId
                && m.sessionId === requestedSessionId,
            )
            ?? members.find(
              (m) =>
                normalizeNodeId(m.nodeId) === targetNodeId
                && m.sessionId?.toLowerCase() === requestedSessionId.toLowerCase(),
            )
          )
        : members.find(
            (m) =>
              normalizeNodeId(m.nodeId) === targetNodeId
              && m.taskId === targetTaskId
              && m.alive
              && Boolean(m.sessionId),
          ) ?? members.find(
            (m) =>
              normalizeNodeId(m.nodeId) === targetNodeId
              && m.taskId === targetTaskId
              && Boolean(m.sessionId),
          );

      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId: targetNodeId,
          taskId: targetTaskId,
          sessionId: requestedSessionId,
        },
        agentAvatarIndex,
      );
      const nodeSnapshot = getNodeTasksAndRepos(targetNodeId);
      const matchedTask = nodeSnapshot.tasks.find((t) => t.id === targetTaskId);
      const matchedTaskSession = requestedSessionId
        ? matchedTask?.sessions.find((s) => s.id === requestedSessionId)
        : matchedTask?.sessions[0];

      const resolvedSessionId =
        requestedSessionId || matchedMember?.sessionId || authMeta?.sessionId || matchedTaskSession?.id || null;
      const resolvedProvider =
        target.provider || matchedMember?.provider || authMeta?.provider || matchedTaskSession?.provider || null;
      const resolvedRepo = matchedMember?.repos?.[0] || matchedTask?.repos?.[0];
      const resolvedLabel =
        target.label?.trim()
        || authMeta?.name?.trim()
        || matchedMember?.sessionLabel?.trim()
        || matchedTaskSession?.label?.trim()
        || matchedTask?.title?.trim()
        || targetTaskId;

      if (resolvedSessionId) {
        workspaceActions.openTaskSession(
          {
            provider: toSupportedProvider(resolvedProvider),
            id: resolvedSessionId,
            label: resolvedLabel,
          },
          resolvedRepo,
          targetTaskId,
          targetNodeId,
        );
        return;
      }
      setFocusedTask(targetTaskId, targetNodeId);
    },
    [agentAvatarIndex, getNodeTasksAndRepos, members, setFocusedTask, workspaceActions],
  );

  const ownerSessionLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      const isOwnerMember = member.role === 'owner' || member.taskId === '_friday';
      const sid = member.sessionId?.trim();
      const label = member.sessionLabel?.trim();
      if (isOwnerMember && sid && label) {
        map.set(sid, label);
      }
    }
    return map;
  }, [members]);

  const syncMentionAtCaret = useCallback(
    (value: string, caret: number | null | undefined) => {
      if (isComposingRef.current) return;
      const pos = typeof caret === 'number' ? caret : value.length;
      const found = findActiveMentionQuery(value, pos);
      setActiveMention(found);
      setMentionIndex(0);
    },
    [setActiveMention],
  );

  const handleSelectMentionCandidate = useCallback(
    (candidate: MentionCandidate) => {
      const targetChannelId = activeChannelId;
      const displayToken = `@${candidate.insertToken}`;
      const replacement = `${displayToken} `;
      const existingMentions = selectedMentionsByChannelRef.current[targetChannelId] ?? [];
      if (!existingMentions.some((item) => item.mentionTarget === candidate.mentionTarget)) {
        selectedMentionsByChannelRef.current[targetChannelId] = [
          ...existingMentions,
          { displayToken, mentionTarget: candidate.mentionTarget },
        ];
      }
      setChannelDraftText(targetChannelId, (prev) => {
        if (!activeMention) {
          const needsSpace = prev.length > 0 && !/\s$/.test(prev);
          return `${prev}${needsSpace ? ' ' : ''}${replacement}`;
        }
        const before = prev.slice(0, activeMention.start);
        const after = prev.slice(activeMention.end);
        return `${before}${replacement}${after}`;
      });
      const nextCaret = activeMention ? activeMention.start + replacement.length : undefined;
      setActiveMention(null);
      setMentionIndex(0);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        if (typeof nextCaret === 'number') {
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [activeChannelId, activeMention, setActiveMention, setChannelDraftText],
  );

  const triggerAtMentionPicker = useCallback(() => {
    const targetChannelId = activeChannelId;
    const el = textareaRef.current;
    const start = el?.selectionStart ?? draft.length;
    const end = el?.selectionEnd ?? draft.length;
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const prefixSpace = before.length > 0 && !/[\s(（[【,，。:：;；]$/.test(before) ? ' ' : '';
    const nextValue = `${before}${prefixSpace}@${after}`;
    const nextCaret = before.length + prefixSpace.length + 1;
    setChannelDraftText(targetChannelId, nextValue);
    setActiveMention({ start: nextCaret - 1, end: nextCaret, query: '' });
    setMentionIndex(0);
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCaret, nextCaret);
    });
  }, [activeChannelId, draft, setActiveMention, setChannelDraftText]);

  const uploadPendingImages = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    const targetChannelId = activeChannelIdRef.current;
    setUploadError(null, targetChannelId);

    const existingCount = draftsByChannelRef.current[targetChannelId]?.pendingImages.length ?? 0;
    const remainingSlots = CHAT_IMAGE_MAX_COUNT - existingCount;
    if (remainingSlots <= 0) {
      setUploadError(`单条消息最多附带 ${CHAT_IMAGE_MAX_COUNT} 张图片`, targetChannelId);
      return;
    }

    const accepted = files.slice(0, remainingSlots);
    if (files.length > remainingSlots) {
      setUploadError(`单条消息最多附带 ${CHAT_IMAGE_MAX_COUNT} 张图片，已截取前 ${remainingSlots} 张`, targetChannelId);
    }

    const oversized = accepted.find((file) => file.size > CHAT_IMAGE_MAX_BYTES);
    if (oversized) {
      setUploadError(`图片 ${oversized.name || '文件'} 超过 5MB 限制`, targetChannelId);
      return;
    }

    const staged: PendingChatImage[] = accepted.map((file, idx) => ({
      id: `img-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      name: file.name || `screenshot-${idx + 1}.png`,
      previewUrl: typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : '',
      status: 'uploading',
    }));

    setChannelDraftImages(targetChannelId, (prev) => [...prev, ...staged]);

    try {
      const formData = new FormData();
      accepted.forEach((file) => formData.append('images', file));
      const response = await api.assets.uploadImages(formData);
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        throw new Error(readApiErrorMessage(payload) || '图片上传失败，请重试');
      }
      const uploaded = payload && typeof payload === 'object' && 'images' in payload
        ? (payload as { images?: Array<{ path?: string }> }).images
        : null;
      if (
        !Array.isArray(uploaded)
        || uploaded.length !== accepted.length
        || uploaded.some((item) => !item || typeof item.path !== 'string' || !item.path.trim())
      ) {
        throw new Error('图片上传返回路径不完整，请重试');
      }

      const pathById = new Map<string, string>();
      staged.forEach((item, index) => {
        pathById.set(item.id, uploaded[index].path!.trim());
      });

      setChannelDraftImages(targetChannelId, (prev) =>
        prev.map((item) => {
          const resolvedPath = pathById.get(item.id);
          if (!resolvedPath) return item;
          return {
            ...item,
            status: 'ready',
            uploadedPath: resolvedPath,
          };
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : '图片上传失败，请重试';
      if (activeChannelIdRef.current === targetChannelId) {
        setUploadError(message, targetChannelId);
      }
      const failedIds = new Set(staged.map((item) => item.id));
      setChannelDraftImages(targetChannelId, (prev) =>
        prev.map((item) =>
          failedIds.has(item.id)
            ? { ...item, status: 'error', errorMessage: message }
            : item,
        ),
      );
    }
  }, [setChannelDraftImages, setUploadError]);

  const handleRemovePendingImage = useCallback((id: string) => {
    const targetChannelId = activeChannelIdRef.current;
    const existingTarget = (draftsByChannelRef.current[targetChannelId]?.pendingImages ?? []).find(
      (item) => item.id === id,
    );
    if (existingTarget?.previewUrl) {
      const removedSrc = existingTarget.previewUrl;
      setPreviewPendingImageState((current) => (current?.src === removedSrc ? null : current));
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(removedSrc);
      }
    }
    setChannelDraftImages(targetChannelId, (prev) => prev.filter((item) => item.id !== id));
    setUploadError(null, targetChannelId);
  }, [setChannelDraftImages, setUploadError]);

  const handleComposerPaste = useCallback(
    (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
      const files = extractImageFilesFromTransfer(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      void uploadPendingImages(files);
    },
    [uploadPendingImages],
  );

  const handleComposerDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    const hasFiles = Array.from(event.dataTransfer?.types || []).includes('Files');
    if (!hasFiles) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setIsDraggingImages(true);
  }, []);

  const handleComposerDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setIsDraggingImages(false);
  }, []);

  const handleComposerDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      setIsDraggingImages(false);
      const files = extractImageFilesFromTransfer(event.dataTransfer);
      if (files.length === 0) return;
      event.preventDefault();
      void uploadPendingImages(files);
    },
    [uploadPendingImages],
  );

  const handleFileInputChange = useCallback(
    (event: ReactChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      if (files.length === 0) return;
      void uploadPendingImages(files);
    },
    [uploadPendingImages],
  );

  const readyPendingImages = useMemo(
    () => pendingImages.filter((item) => item.status === 'ready' && Boolean(item.uploadedPath)),
    [pendingImages],
  );
  const hasUploadingImages = useMemo(
    () => pendingImages.some((item) => item.status === 'uploading'),
    [pendingImages],
  );
  const canSendMessage = !isSending
    && !hasUploadingImages
    && (draft.trim().length > 0 || readyPendingImages.length > 0);

  const handleSend = useCallback(async () => {
    const targetChannelId = activeChannelId;
    const rawDraft = draft;
    const trimmed = rawDraft.trim();
    const stagedSnapshot = draftsByChannelRef.current[targetChannelId]?.pendingImages ?? pendingImages;
    const currentReady = stagedSnapshot.filter(
      (item) => item.status === 'ready' && Boolean(item.uploadedPath),
    );
    const uploadingNow = stagedSnapshot.some((item) => item.status === 'uploading');
    if (isSending || uploadingNow || (!trimmed && currentReady.length === 0)) return;

    const mentionsSnapshot = selectedMentionsByChannelRef.current[targetChannelId] ?? [];
    const artifactPaths = currentReady.map((item) => item.uploadedPath!);
    const resolvedMentions = Array.from(
      new Set(
        mentionsSnapshot
          .filter((entry) => trimmed.includes(entry.displayToken))
          .map((entry) => entry.mentionTarget),
      ),
    );
    clearChannelDraft(targetChannelId, { revokeObjectUrls: false });
    setUploadErrorState((prev) => (prev?.channelId === targetChannelId ? null : prev));
    setActiveMentionState((prev) => (prev?.channelId === targetChannelId ? null : prev));
    selectedMentionsByChannelRef.current[targetChannelId] = [];

    const sent = await sendMessage(
      trimmed || '[图片]',
      resolvedMentions.length > 0 ? resolvedMentions : undefined,
      targetChannelId,
      artifactPaths.length > 0 ? artifactPaths : undefined,
    );
    if (!sent) {
      setChannelDraftText(targetChannelId, (prev) => (prev ? prev : rawDraft));
      setChannelDraftImages(targetChannelId, (prev) => (prev.length > 0 ? prev : stagedSnapshot));
      selectedMentionsByChannelRef.current[targetChannelId] = mentionsSnapshot;
      return;
    }
    if (typeof URL.revokeObjectURL === 'function') {
      for (const item of stagedSnapshot) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    }
    if (activeChannelIdRef.current === targetChannelId) {
      isAtBottomRef.current = true;
      scrollToBottom();
    }
  }, [
    activeChannelId,
    clearChannelDraft,
    draft,
    isSending,
    pendingImages,
    scrollToBottom,
    sendMessage,
    setChannelDraftImages,
    setChannelDraftText,
  ]);

  const handleComposerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      // Protect Chinese / Japanese / Korean IME composition from premature selection or submission.
      if (
        isComposingRef.current
        || event.nativeEvent.isComposing
        || event.keyCode === 229
      ) {
        return;
      }

      if (mentionMenuOpen) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setMentionIndex((prev) => (prev + 1) % visibleMentionCandidates.length);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          setMentionIndex(
            (prev) => (prev - 1 + visibleMentionCandidates.length) % visibleMentionCandidates.length,
          );
          return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          const chosen = visibleMentionCandidates[safeMentionIndex];
          if (chosen) {
            handleSelectMentionCandidate(chosen);
          }
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          setActiveMention(null);
          return;
        }
      }

      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void handleSend();
      }
    },
    [
      handleSelectMentionCandidate,
      handleSend,
      mentionMenuOpen,
      safeMentionIndex,
      setActiveMention,
      visibleMentionCandidates,
    ],
  );

  const channelDisplay = useMemo(() => resolveChannelDisplay(activeChannel), [activeChannel]);
  const agentParticipants = useMemo(
    () => activeChannel.participants.filter((p) => p.kind !== 'user'),
    [activeChannel.participants],
  );
  const isTransparentAgentDm = !isGroupChannel && agentParticipants.length >= 2;
  const projectGroupTarget = useMemo(
    () => (isProjectGroup ? resolveProjectChannelTarget(activeChannel) : null),
    [activeChannel, isProjectGroup],
  );

  const primaryDmTarget = useMemo(() => {
    if (isGroupChannel) return null;
    const primary = channelDisplay.focusAgent;
    const taskId = primary?.taskId?.trim();
    if (!primary || !taskId) return null;
    const isOwner = primary.kind === 'owner' || taskId === '_friday';
    const nodeId = isOwner ? LOCAL_NODE_ID : normalizeNodeId(primary.nodeId);
    const sessionId = primary.sessionId?.trim() || null;
    const primaryAgentId = (primary as typeof primary & { agentId?: string | null }).agentId?.trim() || null;
    const authMeta = lookupAuthoritativeAgentMeta(
      { nodeId, agentId: primaryAgentId, taskId, sessionId },
      agentAvatarIndex,
    );
    const nodeTasks = isOwner && localFridayTask
      ? [localFridayTask]
      : getNodeTasksAndRepos(nodeId).tasks;
    const matchedTask = nodeTasks.find((t) => t.id === taskId) ?? null;
    const matchedSession = sessionId
      ? matchedTask?.sessions.find((s) => s.id === sessionId) ?? null
      : null;
    const matchedMember = sessionId
      ? members.find(
          (m) =>
            normalizeNodeId(m.nodeId) === nodeId
            && m.taskId === taskId
            && m.sessionId === sessionId,
        ) ?? null
      : null;
    const taskTitle = isOwner
      ? '星期五'
      : (matchedTask?.title?.trim() || primary.taskTitle?.trim() || taskId);
    const sessionLabel = sessionId
      ? (!isOwner && authMeta?.name?.trim()
        ? authMeta.name.trim()
        : matchedSession?.label?.trim()
          || matchedMember?.sessionLabel?.trim()
          || primary.sessionLabel?.trim()
          || sessionId.slice(0, 12))
      : null;
    const provider = matchedSession?.provider ?? (matchedMember?.provider ? toSupportedProvider(matchedMember.provider) : null);
    return {
      taskId,
      nodeId,
      sessionId,
      provider,
      isOwner,
      taskTitle,
      sessionLabel,
      hasExplicitLabel: Boolean((!isOwner && authMeta?.name?.trim()) || matchedSession?.label?.trim() || primary.sessionLabel?.trim()),
      hasResolvedTask: Boolean(matchedTask),
    };
  }, [agentAvatarIndex, channelDisplay, getNodeTasksAndRepos, isGroupChannel, localFridayTask, members]);

  const dmPersonalContext = useMemo(() => {
    if (isGroupChannel) return null;
    const candidate =
      channelDisplay.focusAgent
      ?? agentParticipants.find((p) => p.kind !== 'owner' && p.taskId !== '_friday')
      ?? agentParticipants[0]
      ?? null;
    if (!candidate) return null;
    const taskId = candidate.taskId?.trim() || null;
    const isOwner = candidate.kind === 'owner' || taskId === '_friday';
    const rawNodeId = isOwner ? LOCAL_NODE_ID : normalizeNodeId(candidate.nodeId);
    const candidateAgentId = (candidate as typeof candidate & { agentId?: string | null }).agentId?.trim() || null;
    const sessionId = candidate.sessionId?.trim() || null;
    const authMeta = lookupAuthoritativeAgentMeta(
      { nodeId: rawNodeId, agentId: candidateAgentId, taskId, sessionId },
      agentAvatarIndex,
    );
    const workspaceDir =
      authMeta?.workspaceDir?.trim()
      || (isOwner ? localFridayTask?.taskDir?.trim() : null)
      || null;
    if (!workspaceDir) return null;
    const nodeId = isOwner ? LOCAL_NODE_ID : normalizeNodeId(authMeta?.nodeId || rawNodeId);
    const label =
      authMeta?.name?.trim()
      || (isOwner ? '星期五' : candidate.label?.trim() || taskId || '个人目录');
    return {
      nodeId,
      isRemote: isRemoteNodeId(nodeId),
      workspaceDir,
      cleanWorkspaceDir: workspaceDir.replace(/[\\/]+$/, ''),
      label,
    };
  }, [agentAvatarIndex, agentParticipants, channelDisplay.focusAgent, isGroupChannel, localFridayTask?.taskDir]);

  const isDmPersonalDirActive = useMemo(() => {
    if (!dmPersonalContext || !activeRepoDrawer) return false;
    if (normalizeNodeId(activeRepoDrawer.nodeId) !== dmPersonalContext.nodeId) return false;
    const normActive = activeRepoDrawer.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const normPersonal = dmPersonalContext.workspaceDir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return Boolean(normPersonal && normActive === normPersonal);
  }, [activeRepoDrawer, dmPersonalContext]);

  const headerSubtitle = isProjectGroup
    ? `${agentParticipants.length > 0 ? `${agentParticipants.length} 位项目成员 · ` : ''}项目专属群聊`
    : isMainGroup
      ? `${onlineMemberCount} 位在线 · 全员协作总群`
      : isTransparentAgentDm
        ? '透明围观中 · 可直接发消息插话'
      : agentParticipants[0]?.nodeName
        ? `单聊 · ${agentParticipants[0].nodeName}`
        : '1 对 1 单聊';

  const memberAvatarIdByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const member of members) {
      const avatarId = readAvatarPokemonId(
        member as (typeof members)[number] & { avatarPokemonId?: number | null },
      );
      if (avatarId === null) continue;
      const nid = normalizeNodeId(member.nodeId);
      const sid = member.sessionId?.trim();
      if (sid) map.set(`${nid}:${member.taskId}:${sid}`, avatarId);
      if (!map.has(`${nid}:${member.taskId}`)) map.set(`${nid}:${member.taskId}`, avatarId);
    }
    return map;
  }, [members]);

  const participantNameLookup = useMemo(() => {
    const bySession = new Map<string, string>();
    const byTask = new Map<string, string>();
    const taskParticipantCount = new Map<string, number>();

    for (const participant of activeChannel.participants) {
      if (participant.kind === 'user' || participant.kind === 'owner' || participant.taskId === '_friday') continue;
      const pNode = normalizeNodeId(participant.nodeId);
      const name = participant.label?.trim() || participant.sessionLabel?.trim() || '';
      if (!name) continue;
      const sid = participant.sessionId?.trim().toLowerCase();
      if (sid) {
        bySession.set(`${pNode}:${sid}`, name);
      }
      const tid = participant.taskId?.trim();
      if (tid) {
        const taskKey = `${pNode}:${tid}`;
        const nextCount = (taskParticipantCount.get(taskKey) ?? 0) + 1;
        taskParticipantCount.set(taskKey, nextCount);
        if (nextCount === 1) {
          byTask.set(taskKey, name);
        } else {
          byTask.delete(taskKey);
        }
      }
    }

    const soleDmPeerName =
      !isGroupChannel && agentParticipants.length === 1 && agentParticipants[0].kind !== 'owner' && agentParticipants[0].taskId !== '_friday'
        ? (agentParticipants[0].label?.trim() || agentParticipants[0].sessionLabel?.trim() || null)
        : null;

    const userDisplayName =
      activeChannel.participants.find((p) => p.kind === 'user')?.label?.trim() || null;

    return { bySession, byTask, soleDmPeerName, userDisplayName };
  }, [activeChannel.participants, agentParticipants, isGroupChannel]);

  const handleResolveArtifact = useCallback(
    (artifactPath: string, messageNodeId?: string | null, taskId?: string | null) =>
      resolveMessageArtifactTarget({
        artifactPath,
        messageNodeId: messageNodeId ?? undefined,
        taskId: taskId ?? undefined,
        nodes: routingNodes,
        localWorkbenchRoot,
        getNodeTasksAndRepos,
      }),
    [getNodeTasksAndRepos, localWorkbenchRoot, routingNodes],
  );

  const handleUpdateProjectGroupAvatar = useCallback(
    async (avatar: string) => {
      const response = await authenticatedFetch(
        `/api/group/channels/${encodeURIComponent(activeChannel.id)}/avatar`,
        {
          method: 'PATCH',
          body: JSON.stringify({ avatar }),
        },
      );
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        const message = readApiErrorMessage(payload) || '更新项目群头像失败';
        throw new Error(message);
      }
      await refreshChannels();
    },
    [activeChannel.id, refreshChannels],
  );

  const busyChannelByMember = useMemo(
    () => resolveBusyChannelByMember(channels, members, messagesByChannel),
    [channels, members, messagesByChannel],
  );

  const busyStatus = useMemo(() => {
    type BusyActor = {
      key: string;
      taskId: string;
      nodeId: string;
      sessionId: string | null;
      avatarPokemonId?: number | null;
      isOwner: boolean;
      displayName: string;
    };

    const busyMembers = members.filter(
      (member) =>
        member.alive
        && member.busy
        && !(member.taskId === '_friday' && normalizeNodeId(member.nodeId) !== LOCAL_NODE_ID),
    );
    if (busyMembers.length === 0) return null;

    const toActor = (member: (typeof busyMembers)[number]): BusyActor => {
      const nodeId = normalizeNodeId(member.nodeId);
      const isOwner = member.role === 'owner' || member.taskId === '_friday';
      const authMeta = lookupAuthoritativeAgentMeta(
        { nodeId, taskId: member.taskId, sessionId: member.sessionId },
        agentAvatarIndex,
      );
      const taskTitle = isOwner ? '星期五' : (member.taskTitle?.trim() || member.taskId);
      const displayName =
        authMeta?.name?.trim()
        || formatMentionDisplayName(taskTitle, member.sessionLabel, member.taskId);
      return {
        key: member.memberId || `${nodeId}:${member.taskId}:${member.sessionId ?? ''}`,
        taskId: member.taskId,
        nodeId,
        sessionId: member.sessionId ?? null,
        avatarPokemonId:
          authMeta?.avatarPokemonId
          ?? lookupAuthoritativeAvatarPokemonId(
            { nodeId, taskId: member.taskId, sessionId: member.sessionId },
            agentAvatarIndex,
          )
          ?? readAvatarPokemonId(
            member as (typeof members)[number] & { avatarPokemonId?: number | null },
          ),
        isOwner,
        displayName,
      };
    };

    if (isMainGroup) {
      const seen = new Set<string>();
      const items: BusyActor[] = [];
      for (const member of busyMembers) {
        const actor = toActor(member);
        if (seen.has(actor.key)) continue;
        seen.add(actor.key);
        items.push(actor);
      }
      if (items.length === 0) return null;
      const names = items.map((item) => item.displayName);
      const label =
        items.length <= 2
          ? `${names.join('、')} 正在处理中…`
          : `${names.slice(0, 2).join('、')} 等 ${items.length} 位正在处理中…`;
      return { items, label };
    }

    if (isProjectGroup) {
      const seen = new Set<string>();
      const items: BusyActor[] = [];
      for (const participant of agentParticipants) {
        if (!participant.taskId) continue;
        const pNode = normalizeNodeId(participant.nodeId);
        const pMeta = participant as typeof participant & { agentId?: string | null };
        const pAgentId = pMeta.agentId?.trim() || null;
        const pSession = participant.sessionId?.trim() || null;
        const found = busyMembers.find((member) => {
          if (normalizeNodeId(member.nodeId) !== pNode) return false;
          if (pSession) {
            return (member.sessionId?.trim() || '').toLowerCase() === pSession.toLowerCase();
          }
          if (pAgentId) return false;
          return member.taskId === participant.taskId;
        });
        if (!found) continue;
        const actor = toActor(found);
        if (seen.has(actor.key)) continue;
        seen.add(actor.key);
        items.push(actor);
      }
      if (items.length === 0) return null;
      const names = items.map((item) => item.displayName);
      const label =
        items.length <= 2
          ? `${names.join('、')} 正在处理中…`
          : `${names.slice(0, 2).join('、')} 等 ${items.length} 位正在处理中…`;
      return { items, label };
    }

    // DM channel: surface live busy status directly for any matching busy participant (single source of truth).
    const matchedItems: BusyActor[] = [];
    const seen = new Set<string>();
    for (const participant of agentParticipants) {
      if (!participant.taskId) continue;
      const pNode = normalizeNodeId(participant.nodeId);
      const pSession = participant.sessionId?.trim() || null;
      const found = busyMembers.find((member) => {
        if (normalizeNodeId(member.nodeId) !== pNode || member.taskId !== participant.taskId) {
          return false;
        }
        if (pSession && member.sessionId !== pSession) {
          return false;
        }
        return true;
      });
      if (!found) continue;
      const actor = toActor(found);
      if (seen.has(actor.key)) continue;
      seen.add(actor.key);
      matchedItems.push(actor);
    }
    if (matchedItems.length === 0) return null;
    const label = isTransparentAgentDm
      ? `${matchedItems.map((item) => item.displayName).join('、')} 正在处理中…`
      : '对方正在处理中…';
    return { items: matchedItems, label };
  }, [agentAvatarIndex, agentParticipants, isMainGroup, isProjectGroup, isTransparentAgentDm, members]);

  return (
    <section
      data-testid="group-chat-panel"
      aria-label="FRIDAY 聊天工作区"
      className="relative flex h-full w-full overflow-hidden bg-background text-foreground"
    >
      {mobileChannelsOpen && (
        <div
          data-testid="mobile-chat-channels-drawer"
          className="fixed inset-0 z-40 flex md:hidden"
        >
          <div
            aria-hidden="true"
            onClick={() => setMobileChannelsOpen(false)}
            className="absolute inset-0 bg-black/45 backdrop-blur-[1px]"
          />
          <div className="relative z-10 h-full w-[260px] max-w-[82vw] bg-card shadow-2xl">
            <GroupChatChannelSidebar
              channels={channels}
              activeChannelId={activeChannelId}
              members={members}
              unassignedTasks={unassignedTasks}
              agentAvatarIndex={agentAvatarIndex}
              onlineMemberCount={onlineMemberCount}
              messagesByChannel={messagesByChannel}
              draftsByChannel={draftsByChannel}
              onSelectChannel={handleSelectChannel}
              onStartDm={async (target) => {
                setMobileChannelsOpen(false);
                return startDmChannel(target);
              }}
            />
          </div>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col bg-background">
        <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background/95 px-4">
          <div className="flex min-w-0 shrink items-center gap-2.5">
            <button
              type="button"
              data-testid="mobile-chat-channels-toggle"
              aria-label="切换会话"
              aria-expanded={mobileChannelsOpen}
              title="切换会话"
              onClick={() => setMobileChannelsOpen((prev) => !prev)}
              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors md:hidden ${
                mobileChannelsOpen
                  ? 'bg-primary/10 text-primary hover:bg-primary/15'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              <PanelLeft className="h-4 w-4" />
            </button>

            {isProjectGroup ? (
              <button
                type="button"
                data-testid="project-group-avatar-trigger"
                title="点击更换项目群头像"
                aria-label="更换项目群头像"
                onClick={() => setProjectAvatarPickerOpen(true)}
                className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md p-0.5 transition-transform hover:scale-105 hover:bg-accent/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
              >
                <ProjectAvatar
                  avatar={readChannelAvatar(activeChannel as typeof activeChannel & { avatar?: string | null })}
                  seed={resolveProjectChannelBadgeSeed(activeChannel)}
                  label={channelDisplay.title}
                  size="sm"
                  dimmed={isArchivedProjectGroup}
                />
              </button>
            ) : (
              <GroupChannelAvatar
                channel={activeChannel}
                members={members}
                agentAvatarIndex={agentAvatarIndex}
                busyChannelByMember={busyChannelByMember}
                size="sm"
              />
            )}

            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                {primaryDmTarget?.sessionId && primaryDmTarget.sessionLabel ? (
                  <h2
                    data-testid="chat-active-channel-title"
                    className="flex min-w-0 items-center text-[13px] font-semibold text-foreground"
                  >
                    {primaryDmTarget.isOwner
                      && primaryDmTarget.sessionLabel.trim() !== primaryDmTarget.taskTitle.trim()
                      && !/^星期五(?:\s*[·-]|$)/.test(primaryDmTarget.sessionLabel.trim()) && (
                      <span className="max-w-[140px] shrink-0 truncate">
                        {primaryDmTarget.taskTitle}
                        {' · '}
                      </span>
                    )}
                    <SessionInlineRenameControl
                      taskId={primaryDmTarget.taskId}
                      nodeId={primaryDmTarget.nodeId}
                      sessionId={primaryDmTarget.sessionId}
                      provider={primaryDmTarget.provider}
                      currentLabel={
                        primaryDmTarget.isOwner && /^星期五\s*[·-]/.test(primaryDmTarget.sessionLabel.trim())
                          ? formatOwnerDisplayName(primaryDmTarget.sessionLabel)
                          : primaryDmTarget.sessionLabel
                      }
                      hasExplicitLabel={primaryDmTarget.hasExplicitLabel}
                      fallbackTitle={primaryDmTarget.sessionId.slice(0, 12)}
                      testIdPrefix="chat-header-session-rename"
                      triggerClassName="px-0.5 py-0 text-[13px] font-semibold text-foreground hover:bg-accent/70"
                      inputClassName="h-5 w-36 max-w-[180px] text-xs font-normal"
                      onRenamed={() => {
                        void refreshMembers();
                        void refreshChannels();
                      }}
                    />
                  </h2>
                ) : (
                  <h2
                    data-testid="chat-active-channel-title"
                    className="truncate text-[13px] font-semibold text-foreground"
                  >
                    {channelDisplay.title}
                  </h2>
                )}
                {isArchivedProjectGroup && (
                  <span
                    data-testid="chat-header-archived-badge"
                    className="shrink-0 rounded-[2px] border border-border/80 bg-muted/85 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
                  >
                    已结项
                  </span>
                )}
                {channelDisplay.badge && (
                  <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[9px] font-medium text-muted-foreground">
                    {channelDisplay.badge}
                  </span>
                )}
              </div>
              <p className="flex items-center gap-1 truncate text-[11px] text-muted-foreground">
                {isTransparentAgentDm && <Eye className="h-3 w-3 shrink-0 text-primary/75" />}
                <span className="truncate">{headerSubtitle}</span>
              </p>
            </div>
          </div>

          <div className="flex min-w-0 shrink items-center gap-2">
            {isProjectGroup && projectGroupTarget && (
              <TaskContextQuickActions
                taskId={projectGroupTarget.taskId}
                nodeId={projectGroupTarget.nodeId}
                popoverAlign="right"
                mode="project"
                className="hidden min-w-0 justify-end sm:flex"
              />
            )}

            {!isGroupChannel && dmPersonalContext && (
              <div
                data-testid="agent-context-quick-actions"
                className="hidden min-w-0 shrink-0 items-center gap-1 sm:flex"
              >
                <button
                  type="button"
                  onClick={() =>
                    toggleRepoDrawer(
                      dmPersonalContext.isRemote
                        ? {
                            name: dmPersonalContext.label,
                            path: dmPersonalContext.workspaceDir,
                            nodeId: dmPersonalContext.nodeId,
                          }
                        : {
                            name: dmPersonalContext.label,
                            path: dmPersonalContext.workspaceDir,
                          },
                    )
                  }
                  title={`打开个人目录：${dmPersonalContext.workspaceDir}`}
                  className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                    isDmPersonalDirActive
                      ? 'border-primary bg-primary/15 text-primary'
                      : 'border-border/80 bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground'
                  }`}
                >
                  <Folder className="h-2.5 w-2.5 shrink-0" />
                  个人目录
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const agentsPath = `${dmPersonalContext.cleanWorkspaceDir}/AGENTS.md`;
                    workspaceActions.openTaskFile(agentsPath, dmPersonalContext.nodeId || LOCAL_NODE_ID);
                  }}
                  title={`${dmPersonalContext.cleanWorkspaceDir}/AGENTS.md`}
                  className="inline-flex items-center gap-1 rounded border border-border/80 bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                >
                  <FileText className="h-2.5 w-2.5 shrink-0" />
                  AGENTS.md
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const memoryPath = `${dmPersonalContext.cleanWorkspaceDir}/memory.md`;
                    workspaceActions.openTaskFile(memoryPath, dmPersonalContext.nodeId || LOCAL_NODE_ID);
                  }}
                  title={`${dmPersonalContext.cleanWorkspaceDir}/memory.md`}
                  className="inline-flex items-center gap-1 rounded border border-border/80 bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                >
                  <FileText className="h-2.5 w-2.5 shrink-0" />
                  memory
                </button>
              </div>
            )}

            <div className="flex shrink-0 items-center gap-1.5">
              <FeishuChannelSyncButton
                channel={activeChannel}
                onOpenImSettings={() => workspaceActions.openSettings?.('im')}
              />

              {isGroupChannel && !membersSidebarOpen && (
                <button
                  type="button"
                  data-testid="group-chat-toggle-members-sidebar"
                  aria-label="展开群成员"
                  title="展开群成员"
                  onClick={handleToggleMembersSidebar}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <PixelChevronsLeftIcon className="h-3.5 w-3.5" />
                </button>
              )}

              {!isGroupChannel && (
                <button
                  type="button"
                  data-testid="chat-header-pin-button"
                  aria-pressed={isActiveDmPinned}
                  aria-label={isActiveDmPinned ? '取消置顶单聊' : '置顶单聊'}
                  title={isActiveDmPinned ? '取消置顶' : '置顶单聊'}
                  onClick={() => toggleChannelPin(activeChannelId)}
                  className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors ${
                    isActiveDmPinned
                      ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                      : 'border-border/65 bg-card/80 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {isActiveDmPinned ? <PixelPinOffIcon className="h-3.5 w-3.5" /> : <PixelPinIcon className="h-3.5 w-3.5" />}
                </button>
              )}

              {!isGroupChannel && agentParticipants.length === 1 && agentParticipants[0].taskId && (
              <button
                type="button"
                data-testid="chat-header-open-terminal"
                title={`打开 ${channelDisplay.title} 终端 CLI`}
                aria-label={`打开 ${channelDisplay.title} 终端 CLI`}
                onClick={() =>
                  handleOpenMessageTerminal({
                    taskId: agentParticipants[0].taskId!,
                    nodeId: agentParticipants[0].nodeId || LOCAL_NODE_ID,
                    sessionId: agentParticipants[0].sessionId ?? null,
                    label: agentParticipants[0].sessionLabel || agentParticipants[0].label || channelDisplay.title,
                  })
                }
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/65 bg-card/80 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground"
              >
                <PixelTerminalIcon className="h-3.5 w-3.5 shrink-0" />
                <span>终端</span>
              </button>
            )}

            {!isGroupChannel && agentParticipants.length >= 2 && (
              <div className="flex shrink-0 items-center gap-1">
                {agentParticipants
                  .filter((participant) => Boolean(participant.taskId))
                  .map((participant) => {
                    const isOwnerParticipant = participant.kind === 'owner' || participant.taskId === '_friday';
                    const shortLabel = isOwnerParticipant
                      ? formatOwnerDisplayName(participant.sessionLabel)
                      : participant.sessionLabel?.trim() || participant.taskTitle?.trim() || participant.label || participant.taskId!;
                    return (
                      <button
                        key={participant.key}
                        type="button"
                        data-testid={`chat-header-open-terminal-${participant.taskId}-${participant.sessionId || 'task'}`}
                        title={`打开 ${shortLabel} 终端 CLI`}
                        aria-label={`打开 ${shortLabel} 终端 CLI`}
                        onClick={() =>
                          handleOpenMessageTerminal({
                            taskId: participant.taskId!,
                            nodeId: participant.nodeId || LOCAL_NODE_ID,
                            sessionId: participant.sessionId ?? null,
                            label: shortLabel,
                          })
                        }
                        className="inline-flex h-7 max-w-[132px] shrink-0 items-center gap-1 rounded-md border border-border/65 bg-card/80 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground"
                      >
                        <PixelTerminalIcon className="h-3 w-3 shrink-0" />
                        <span className="truncate">{shortLabel}</span>
                      </button>
                    );
                  })}
              </div>
            )}

            {connectionStatus !== 'connected' && (
              <div
                data-testid="chat-connection-warning"
                role="status"
                className={`inline-flex shrink-0 items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium ${
                  connectionStatus === 'disconnected'
                    ? 'bg-destructive/15 text-destructive'
                    : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                }`}
              >
                {connectionStatus === 'disconnected' ? (
                  <WifiOff className="h-3 w-3 shrink-0" />
                ) : (
                  <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                )}
                <span>{connectionStatus === 'disconnected' ? '连接中断' : '连接中…'}</span>
              </div>
            )}
            </div>
          </div>
        </header>

        <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={scrollContainerRef}
            onScroll={handleScroll}
            onWheel={markUserScrollIntent}
            onTouchMove={markUserScrollIntent}
            onPointerDown={handleMessageListPointerDown}
            onKeyDown={handleMessageListKeyDown}
            data-testid="group-chat-message-list"
            className="friday-pixel-grid min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6"
          >
            <div ref={messageListInnerRef} className="flex w-full flex-col gap-3">
              <div ref={topSentinelRef} aria-hidden="true" className="h-px w-full shrink-0" />

              {isLoadingOlder ? (
                <div
                  data-testid="group-chat-loading-older"
                  role="status"
                  className="flex items-center justify-center gap-1.5 py-1.5 text-[11px] text-muted-foreground"
                >
                  <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                  <span>加载更早消息…</span>
                </div>
              ) : !hasMore && messages.length >= ALL_HISTORY_HINT_MIN_COUNT ? (
                <div
                  data-testid="group-chat-history-end"
                  className="flex items-center justify-center py-1 text-[11px] text-muted-foreground/65"
                >
                  <span>已加载全部历史消息</span>
                </div>
              ) : null}

              {isLoading && messages.length === 0 ? (
                <div className="flex h-40 items-center justify-center gap-2 text-xs text-muted-foreground">
                  <PixelBusyMatrix className="h-3 w-3 shrink-0" />
                  <span>正在加载消息…</span>
                </div>
              ) : messages.length === 0 ? (
                <div className="flex h-52 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/70 bg-card/40 px-6 text-center">
                  <PixelDinoMark className="h-7 w-auto text-muted-foreground/30" />
                  <p className="text-[13px] font-medium text-foreground">
                    {isProjectGroup
                      ? '项目群暂无消息'
                      : isMainGroup
                        ? '工作群暂无消息'
                        : `与 ${activeChannel.title} 暂无消息`}
                  </p>
                  <p className="max-w-md text-xs text-muted-foreground">
                    {isProjectGroup
                      ? '本项目成员的沟通与协作动态将实时同步在这里，输入 @ 可精准提及本项目群成员。'
                      : isMainGroup
                        ? '各任务 Agent 发送消息后将实时显示在这里，也可以在下方输入 @ 提及星期五或任意成员。'
                        : '直接在下方输入消息即可开始沟通，所有对话全程透明同步。'}
                  </p>
                </div>
              ) : (
                messages.map((message, index) => {
                  const prev = index > 0 ? messages[index - 1] : null;
                  const prevTs = prev ? Date.parse(prev.createdAt) : Number.NaN;
                  const currTs = Date.parse(message.createdAt);
                  const gapMs = Number.isFinite(prevTs) && Number.isFinite(currTs) ? currTs - prevTs : Number.POSITIVE_INFINITY;
                  const showTimeDivider = !prev || gapMs > TIME_DIVIDER_GAP_MS;
                  const grouped = Boolean(
                    prev
                    && !showTimeDivider
                    && gapMs <= CONSECUTIVE_GROUP_WINDOW_MS
                    && isSameSender(prev, message),
                  );
                  const dividerLabel = showTimeDivider ? formatTimeDivider(message.createdAt) : '';

                  return (
                    <Fragment key={message.id}>
                      {dividerLabel && (
                        <div
                          data-testid="group-time-divider"
                          className="flex justify-center py-1"
                        >
                          <span
                            className={`rounded-sm bg-muted/65 px-2.5 py-0.5 text-[10px] text-muted-foreground/85 ${
                              /^[0-9:\s/APMapm-]+$/.test(dividerLabel) ? 'font-pixel text-[9px]' : 'font-mono'
                            }`}
                          >
                            {dividerLabel}
                          </span>
                        </div>
                      )}
                      <GroupChatMessageCard
                        message={message}
                        grouped={grouped}
                        ownerSessionLabel={
                          message.senderType === 'owner' && message.sessionId
                            ? (ownerSessionLabelById.get(message.sessionId) ?? null)
                            : null
                        }
                        participantNameFallback={
                          (() => {
                            if (message.senderType === 'user') {
                              return participantNameLookup.userDisplayName;
                            }
                            if (message.senderType === 'system' || message.senderType === 'owner') {
                              return null;
                            }
                            const msgNode = normalizeNodeId(message.nodeId);
                            const msgSid = message.sessionId?.trim().toLowerCase();
                            if (msgSid) {
                              const bySession = participantNameLookup.bySession.get(`${msgNode}:${msgSid}`);
                              if (bySession) return bySession;
                            }
                            const msgTask = message.taskId?.trim();
                            if (msgTask) {
                              const byTask = participantNameLookup.byTask.get(`${msgNode}:${msgTask}`);
                              if (byTask) return byTask;
                            }
                            return participantNameLookup.soleDmPeerName;
                          })()
                        }
                        senderAvatarPokemonId={
                          (() => {
                            const msgNode = normalizeNodeId(message.nodeId);
                            const msgTask = message.senderType === 'owner' ? '_friday' : message.taskId?.trim();
                            const authoritative = lookupAuthoritativeAvatarPokemonId(
                              {
                                nodeId: msgNode,
                                taskId: msgTask,
                                sessionId: message.sessionId,
                              },
                              agentAvatarIndex,
                            );
                            if (authoritative !== null) return authoritative;
                            if (!msgTask) return null;
                            if (message.sessionId) {
                              const bySession = memberAvatarIdByKey.get(`${msgNode}:${msgTask}:${message.sessionId}`);
                              if (bySession !== undefined) return bySession;
                            }
                            return memberAvatarIdByKey.get(`${msgNode}:${msgTask}`) ?? null;
                          })()
                        }
                        senderLevel={
                          (() => {
                            if (message.senderType === 'user' || message.senderType === 'system') {
                              return null;
                            }
                            const msgNode =
                              message.senderType === 'owner'
                                ? LOCAL_NODE_ID
                                : normalizeNodeId(message.nodeId);
                            const msgTask = message.senderType === 'owner' ? '_friday' : message.taskId?.trim();
                            return (
                              lookupAuthoritativeAgentMeta(
                                {
                                  nodeId: msgNode,
                                  taskId: msgTask,
                                  sessionId: message.sessionId,
                                },
                                agentAvatarIndex,
                              )?.level ?? null
                            );
                          })()
                        }
                        resolveArtifact={handleResolveArtifact}
                        onOpenArtifact={handleOpenArtifact}
                        onFocusTask={handleFocusTask}
                        onOpenTerminal={handleOpenMessageTerminal}
                      />
                    </Fragment>
                  );
                })
              )}
            </div>
          </div>

          {(isAwayFromBottom || pendingNewCount > 0) && (
            <button
              type="button"
              data-testid="group-chat-scroll-to-bottom"
              onClick={handleJumpToBottom}
              className={`absolute bottom-4 right-5 z-20 inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium shadow-md backdrop-blur-md transition-all hover:-translate-y-0.5 sm:right-6 ${
                pendingNewCount > 0
                  ? 'border-primary/40 bg-primary text-primary-foreground shadow-primary/20 hover:opacity-95'
                  : 'border-border/75 bg-card/95 text-foreground hover:border-primary/40 hover:text-primary'
              }`}
            >
              <ArrowDown className="h-3.5 w-3.5 shrink-0" />
              <span>{pendingNewCount > 0 ? `${pendingNewCount} 条新消息` : '回到底部'}</span>
            </button>
          )}
        </div>

        {(error || uploadError) && (
          <div className="border-t border-destructive/30 bg-destructive/10 px-5 py-1.5 text-xs text-destructive sm:px-6">
            {uploadError || error}
          </div>
        )}

        <footer className="shrink-0 bg-background px-5 pb-4 pt-7 sm:px-6">
          <div className="relative">
            {mentionMenuOpen && (
              <GroupChatMentionMenu
                candidates={visibleMentionCandidates}
                highlightedIndex={safeMentionIndex}
                onHighlight={setMentionIndex}
                onSelect={handleSelectMentionCandidate}
              />
            )}

            <div
              data-testid="group-chat-composer-card"
              onDragOver={handleComposerDragOver}
              onDragLeave={handleComposerDragLeave}
              onDrop={handleComposerDrop}
              className={`group/composer relative rounded-[4px] border bg-card transition-all focus-within:border-primary/70 focus-within:shadow-[2px_2px_0_0_hsl(var(--primary)/0.25)] ${
                isDraggingImages
                  ? 'border-primary ring-2 ring-primary/25'
                  : 'border-border/75'
              }`}
            >
              <GroupChatComposerNameplate
                channel={activeChannel}
                members={members}
                agentAvatarIndex={agentAvatarIndex}
                busyChannelByMember={busyChannelByMember}
                busyStatus={busyStatus}
              />
              <GroupChatComposerCornerBrackets />
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                multiple
                aria-label="选择聊天图片"
                data-testid="group-chat-image-input"
                onChange={handleFileInputChange}
                className="hidden"
              />

              {pendingImages.length > 0 && (
                <div
                  data-testid="group-chat-pending-images"
                  className="flex flex-wrap gap-2 px-3.5 pt-4"
                >
                  {pendingImages.map((image) => (
                    <div
                      key={image.id}
                      data-testid="group-chat-pending-image-item"
                      data-upload-status={image.status}
                      className="group relative h-16 w-16 overflow-hidden rounded-lg border border-border/70 bg-muted/40 shadow-sm"
                    >
                      {image.previewUrl ? (
                        <button
                          type="button"
                          aria-label={`预览待发送图片 ${image.name}`}
                          title="点击查看大图"
                          onClick={() =>
                            setPreviewPendingImageState({
                              channelId: activeChannelId,
                              src: image.previewUrl,
                              filename: image.name,
                            })
                          }
                          className="block h-full w-full cursor-zoom-in"
                        >
                          <img
                            src={image.previewUrl}
                            alt={image.name}
                            className={`h-full w-full object-cover ${
                              image.status === 'uploading' ? 'opacity-60' : ''
                            }`}
                          />
                        </button>
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-[10px] text-muted-foreground">
                          图片
                        </div>
                      )}

                      {image.status === 'uploading' && (
                        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/45">
                          <PixelBusyMatrix className="h-3.5 w-3.5" />
                        </div>
                      )}

                      {image.status === 'error' && (
                        <div
                          title={image.errorMessage || '上传失败'}
                          className="pointer-events-none absolute inset-0 flex items-center justify-center bg-destructive/30 text-destructive-foreground"
                        >
                          <AlertCircle className="h-4 w-4" />
                        </div>
                      )}

                      <button
                        type="button"
                        aria-label={`移除图片 ${image.name}`}
                        title="移除图片"
                        onClick={(event) => {
                          event.stopPropagation();
                          handleRemovePendingImage(image.id);
                        }}
                        className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-sm bg-black/65 text-white transition-colors hover:bg-black/85"
                      >
                        <PixelCloseIcon className="h-2.5 w-2.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <textarea
                ref={textareaRef}
                aria-label="发送工作群消息"
                rows={3}
                value={draft}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  setChannelDraftText(activeChannelId, nextValue);
                  syncMentionAtCaret(nextValue, event.target.selectionStart);
                }}
                onPaste={handleComposerPaste}
                onClick={(event) => {
                  syncMentionAtCaret(event.currentTarget.value, event.currentTarget.selectionStart);
                }}
                onKeyUp={(event) => {
                  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
                    syncMentionAtCaret(event.currentTarget.value, event.currentTarget.selectionStart);
                  }
                }}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(event) => {
                  isComposingRef.current = false;
                  syncMentionAtCaret(event.currentTarget.value, event.currentTarget.selectionStart);
                }}
                onKeyDown={handleComposerKeyDown}
                placeholder={
                  isDraggingImages
                    ? '松开即可上传图片…'
                    : isProjectGroup
                      ? `在 ${channelDisplay.title} 中发消息，输入 @ 提及项目成员，可粘贴截图，Enter 发送…`
                      : isMainGroup
                        ? '发消息到工作群，输入 @ 提及星期五或在线成员，可粘贴或拖放图片，Enter 发送…'
                        : isTransparentAgentDm
                          ? `在 ${channelDisplay.title} 中插话发消息，可粘贴截图，Enter 发送…`
                          : `给 ${channelDisplay.title} 发消息，可粘贴截图，Enter 发送…`
                }
                className="max-h-[220px] min-h-[88px] w-full resize-none bg-transparent px-4 pb-2 pt-4 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
              />

              <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="上传图片"
                    title="上传图片（也支持 Cmd+V 粘贴截图或拖放）"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <PixelImageIcon className="h-3.5 w-3.5" />
                    <span>图片</span>
                  </button>

                  <button
                    type="button"
                    aria-label="插入 @"
                    title="输入 @ 提及成员"
                    onClick={triggerAtMentionPicker}
                    className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <PixelAtIcon className="h-3.5 w-3.5" />
                    <span>提及</span>
                  </button>
                </div>

                <div className="flex items-center gap-2.5">
                  <span className="hidden text-[11px] text-muted-foreground/75 sm:inline">
                    Enter 发送 · Shift+Enter 换行
                  </span>
                  <button
                    type="button"
                    disabled={!canSendMessage}
                    onClick={() => void handleSend()}
                    aria-label="发送消息"
                    className="friday-pixel-btn inline-flex h-8 items-center justify-center gap-1.5 bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    {isSending ? <PixelBusyMatrix className="h-3 w-3 shrink-0" /> : <PixelSendIcon className="h-3.5 w-3.5" />}
                    <span>发送</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </footer>
      </div>

      {membersSidebarOpen && (
        <GroupChatMembersSidebar
          activeChannel={activeChannel}
          members={members}
          unassignedTasks={unassignedTasks}
          nodes={memberNodes}
          agentAvatarIndex={agentAvatarIndex}
          isLoading={isLoadingMembers}
          onStartDm={startDmChannel}
          onOpenTerminal={handleOpenMemberTerminal}
          onFocusTask={handleFocusTask}
          onCollapse={handleCollapseMembersSidebar}
        />
      )}

      {previewPendingImage && (
        <ImageLightboxModal
          src={previewPendingImage.src}
          filename={previewPendingImage.filename}
          onClose={() => setPreviewPendingImageState(null)}
        />
      )}

      {isProjectGroup && projectAvatarPickerOpen && (
        <PokemonAvatarPickerModal
          open
          mode="project"
          title={`更换「${channelDisplay.title}」头像`}
          currentProjectAvatar={readChannelAvatar(
            activeChannel as typeof activeChannel & { avatar?: string | null },
          )}
          projectSeed={resolveProjectChannelBadgeSeed(activeChannel)}
          onSelectProjectAvatar={handleUpdateProjectGroupAvatar}
          onClose={() => setProjectAvatarPickerOpen(false)}
        />
      )}
    </section>
  );
});

/** Backward-compatible export alias preserved for existing imports. */
export const GroupChatSidebar = GroupChatPanel;

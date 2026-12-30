import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, History } from 'lucide-react';

import {
  isArchivedAgentTarget,
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  mergeRoutingNodes,
  resolveArtifactNodeId,
  resolveMessageArtifactTarget,
} from '@/modules/group-chat/artifactRouting';
import {
  getMemberBusyKey,
  isAgentToAgentDmChannel,
  isArchivedProjectChannel,
  isProjectGroupChannel,
  resolveBusyChannelByMember,
  resolveChannelDisplay,
  resolveChannelOwnerNodeId,
  resolveProjectChannelBadgeSeed,
  resolveProjectChannelTarget,
} from '@/modules/group-chat/channelDisplay';
import {
  findMatchingAgentRecord,
  usePublishedAgentsSnapshot,
} from '@/modules/group-chat/chatContextMenuHelpers';
import {
  ChatAgentQuickCard,
  type ChatAgentQuickCardTarget,
} from '@/modules/group-chat/components/ChatAgentQuickCard';
import {
  GroupChatInlineStatusBanner,
  type GroupChatInlineDeliveryStatus,
} from '@/modules/group-chat/components/GroupChatInlineStatusBanner';
import { GroupChatPendingQueueBar } from '@/modules/group-chat/components/GroupChatPendingQueueBar';
import {
  deletePendingQueueItem,
  fetchChannelPendingQueue,
  readChannelDefaultResponder,
  steerPendingQueueItem,
  updateChannelDefaultResponder,
  updatePendingQueueItem,
  type GroupChannelDefaultResponder,
  type GroupPendingQueueItem,
} from '@/modules/group-chat/utils/wave3Compat';
import {
  GROUP_MAIN_CHANNEL_ID,
  useGroupChat,
} from '@/modules/group-chat/context/GroupChatContext';
import {
  readAvatarPokemonId,
  readChannelAvatar,
} from '@/modules/group-chat/GroupChatAvatar';
import {
  GroupChatComposer,
  type ComposerBusyActor,
} from '@/modules/group-chat/GroupChatComposer';
import {
  GroupChatHeader,
  type DmPersonalContextInfo,
  type PrimaryDmTargetInfo,
} from '@/modules/group-chat/GroupChatHeader';
import {
  GroupChatMembersSidebar,
  type GroupChatRightSidebarTab,
} from '@/modules/group-chat/GroupChatMembersSidebar';
import type { ProjectFilesRootItem } from '@/modules/group-chat/GroupChatProjectFilesPanel';
import { formatMentionDisplayName } from '@/modules/group-chat/GroupChatMentionMenu';
import { GroupChatMessageCard, type OpenMessageTerminalTarget } from '@/modules/group-chat/GroupChatMessageCard';
import type { SearchSenderOption } from '@/modules/group-chat/GroupChatSearchPanel';
import { useChatComposer } from '@/modules/group-chat/hooks/useChatComposer';
import { useChatScrollAnchor } from '@/modules/group-chat/hooks/useChatScrollAnchor';
import { usePinnedDmChannels } from '@/modules/group-chat/pinnedChannelsStore';
import { PokemonAvatarPickerModal } from '@/modules/group-chat/PokemonAvatarPickerModal';
import {
  buildOfflineRemoteNodeIdSet,
  isRemoteNodeOffline,
  mergeChatNodeStatuses,
  resolveNodeMachineBadge,
  resolvePreferredStructuredMentionId,
} from '@/modules/group-chat/structuredMentions';
import { groupSessionMembersByTask, type SessionMemberItem } from '@/modules/group-chat/taskMemberAggregation';
import { serializeComposerDoc } from '@/modules/group-chat/tiptap/composerDocCodec';
import {
  captureComposerFocusSnapshot,
  FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT,
  restoreComposerFocusSnapshot,
} from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import { useNodes } from '@/modules/nodes';
import { useTasks, type TaskContextDirectoryTarget } from '@/modules/tasks';
import { api, readApiErrorMessage } from '@/shared/api';
import {
  COORDINATOR_TASK_ID,
  isLocalNode,
  isRemoteNode,
  normalizePathKey,
  normalizePeerId,
  toSupportedProvider,
} from '@/shared/nodeRouting';
import type { GroupMessage } from '@/shared/types';
import {
  extractChannelImageDescriptors,
  resolveLightboxGalleryFromDescriptors,
} from '@/modules/group-chat/chatImageAssets';
import {
  ImageLightboxModal,
  PixelBusyMatrix,
  type LightboxImageItem,
} from '@/shared/ui';
import { inferRepoNameFromCwd } from '@/shared/utils';

const ALL_HISTORY_HINT_MIN_COUNT = 10;
const CONSECUTIVE_GROUP_WINDOW_MS = 3 * 60 * 1_000;
const TIME_DIVIDER_GAP_MS = 5 * 60 * 1_000;
const NARROW_VIEWPORT_BREAKPOINT_PX = 768;

function readIsNarrowViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.innerWidth === 'number' && window.innerWidth > 0) {
    return window.innerWidth < NARROW_VIEWPORT_BREAKPOINT_PX;
  }
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(max-width: ${NARROW_VIEWPORT_BREAKPOINT_PX - 1}px)`).matches;
  }
  return false;
}

export const GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY = 'friday.v3.groupChat.membersSidebarCollapsed';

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

export type GroupChatPanelProps = {
  /** Whether the hosting Dockview tab is currently visible/active (controls auto-scroll & read clearing). */
  isActive?: boolean;
};

function formatTimeDivider(iso: string, isFirstOnToday = false): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const sameDay =
    date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return isFirstOnToday ? `今天 ${time}` : time;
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
    pendingOutgoingByChannel,
    hasMore,
    isLoading,
    isLoadingMembers,
    isLoadingOlder,
    isSending,
    error,
    sendNotice,
    clearSendNotice,
    connectionStatus,
    members,
    unassignedTasks,
    memberNodes,
    agentAvatarIndex,
    startDmChannel,
    refreshChannels,
    refreshMembers,
    loadOlderMessages,
    sendMessage,
    retryPendingMessage,
    dismissPendingMessage,
    deleteMessage,
    markRead,
    resumeAutoWakeup,
    pendingFilesDrawerRequest,
    clearChatFilesDrawerRequest,
    pendingSearchRequest,
    clearChatMessageSearchRequest,
    historyBrowse,
    jumpToMessageAround,
    loadHistoryBrowseBefore,
    loadHistoryBrowseAfter,
    exitHistoryBrowse,
  } = useGroupChat();
  const { nodes: workbenchNodes, selfPeerId } = useNodes();
  const publishedAgents = usePublishedAgentsSnapshot();
  const {
    tasks,
    localFridayTask,
    availableRepos,
    getNodeSnapshot,
    setFocusedTask,
    workspaceActions,
  } = useTasks();

  const routingNodes = useMemo(
    () => mergeRoutingNodes(workbenchNodes, memberNodes),
    [memberNodes, workbenchNodes],
  );
  const effectiveMemberNodes = useMemo(
    () => mergeChatNodeStatuses(memberNodes, workbenchNodes),
    [memberNodes, workbenchNodes],
  );
  const offlineRemoteNodeIds = useMemo(
    () => buildOfflineRemoteNodeIdSet(effectiveMemberNodes, workbenchNodes),
    [effectiveMemberNodes, workbenchNodes],
  );
  const localWorkbenchRoot = getNodeSnapshot?.(selfPeerId)?.workbenchRoot;

  const getNodeTasksAndRepos = useCallback(
    (nodeId: string) => {
      const normalized = normalizePeerId(nodeId);
      const snapshot = getNodeSnapshot?.(normalized);
      if (snapshot && (snapshot.tasks.length > 0 || snapshot.availableRepos.length > 0)) {
        return {
          tasks: snapshot.tasks,
          availableRepos: snapshot.availableRepos,
        };
      }
      if (isLocalNode(normalized)) {
        return { tasks, availableRepos };
      }
      return { tasks: [], availableRepos: [] };
    },
    [availableRepos, getNodeSnapshot, tasks],
  );

  const effectiveActive = isActive ?? isOpen;

  // Controls the universal avatar picker modal when clicking the project group header avatar.
  const [projectAvatarPickerOpen, setProjectAvatarPickerOpen] = useState(false);
  // Tracks whether the desktop viewport is narrow (<768px) to default-collapse the right members panel without mobile nested overlays.
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(readIsNarrowViewport);
  const [narrowMembersOpen, setNarrowMembersOpen] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const syncNarrow = () => {
      const next = readIsNarrowViewport();
      setIsNarrowViewport((prev) => {
        if (prev !== next && next) {
          setNarrowMembersOpen(false);
        }
        return next;
      });
    };
    const mql = typeof window.matchMedia === 'function'
      ? window.matchMedia(`(max-width: ${NARROW_VIEWPORT_BREAKPOINT_PX - 1}px)`)
      : null;
    if (mql && typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', syncNarrow);
    }
    window.addEventListener('resize', syncNarrow);
    return () => {
      if (mql && typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', syncNarrow);
      }
      window.removeEventListener('resize', syncNarrow);
    };
  }, []);

  const { isPinned: isChannelPinned, togglePin: toggleChannelPin } = usePinnedDmChannels();
  const isProjectGroup = isProjectGroupChannel(activeChannel);
  const isArchivedProjectGroup = isArchivedProjectChannel(activeChannel);
  const isGroupChannel =
    isProjectGroup || activeChannelId === GROUP_MAIN_CHANNEL_ID || activeChannel.kind === 'group';
  const isMainGroup = isGroupChannel && !isProjectGroup;
  const isTransparentAgentDm = !isGroupChannel && isAgentToAgentDmChannel(activeChannel);
  const isOwnerOffline = useMemo(() => {
    if (isMainGroup || isTransparentAgentDm) return false;
    if (activeChannel.ownerOffline) return true;
    const ownerNodeId = resolveChannelOwnerNodeId(activeChannel);
    return Boolean(ownerNodeId && isRemoteNodeOffline(ownerNodeId, offlineRemoteNodeIds));
  }, [activeChannel, isMainGroup, isTransparentAgentDm, offlineRemoteNodeIds]);
  const isComposerReadOnly = isTransparentAgentDm || isArchivedProjectGroup || isOwnerOffline;
  const composerReadOnlyReason = isTransparentAgentDm
    ? 'oversight'
    : isArchivedProjectGroup
      ? 'archived'
      : isOwnerOffline
        ? 'owner_offline'
        : null;
  const isActiveDmPinned = !isGroupChannel && isChannelPinned(activeChannelId);

  const [membersSidebarCollapsed, setMembersSidebarCollapsed] = useState<boolean>(
    readStoredMembersSidebarCollapsed,
  );
  const [dmSidebarOpen, setDmSidebarOpen] = useState<boolean>(false);
  const [rightSidebarTab, setRightSidebarTab] = useState<GroupChatRightSidebarTab>(
    isGroupChannel ? 'members' : 'info',
  );
  const [selectedFilesRootPath, setSelectedFilesRootPath] = useState<string | null>(null);
  const [adHocFilesRoot, setAdHocFilesRoot] = useState<ProjectFilesRootItem | null>(null);
  const [searchInitialQuery, setSearchInitialQuery] = useState('');
  const [searchFocusToken, setSearchFocusToken] = useState(0);
  const [highlightedMsgUid, setHighlightedMsgUid] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const membersSidebarOpen = isGroupChannel
    ? (isNarrowViewport ? narrowMembersOpen : !membersSidebarCollapsed)
    : dmSidebarOpen;

  const openRightSidebar = useCallback(() => {
    if (!isGroupChannel) {
      setDmSidebarOpen(true);
      return;
    }
    if (isNarrowViewport) {
      setNarrowMembersOpen(true);
    } else {
      setMembersSidebarCollapsed(false);
      writeStoredMembersSidebarCollapsed(false);
    }
  }, [isGroupChannel, isNarrowViewport]);

  const handleCollapseMembersSidebar = useCallback(() => {
    setAdHocFilesRoot(null);
    if (!isGroupChannel) {
      setDmSidebarOpen(false);
      return;
    }
    if (isNarrowViewport) {
      setNarrowMembersOpen(false);
      return;
    }
    setMembersSidebarCollapsed(true);
    writeStoredMembersSidebarCollapsed(true);
  }, [isGroupChannel, isNarrowViewport]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    },
    [],
  );

  // Cmd/Ctrl+F opens the unified right sidebar directly on the Search tab, while strictly never hijacking
  // .xterm terminals, CodeMirror editors, form inputs, dialogs, or already-handled events.
  useEffect(() => {
    if (!effectiveActive) return undefined;
    const isBlockedFocusTarget = (el: HTMLElement | null): boolean => {
      if (!el) return false;
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      return Boolean(el.closest?.('.xterm, [role="dialog"]'));
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'f') return;
      const activeEl = document.activeElement as HTMLElement | null;
      const targetEl = event.target as HTMLElement | null;
      if (isBlockedFocusTarget(activeEl) || isBlockedFocusTarget(targetEl)) {
        return;
      }
      event.preventDefault();
      openRightSidebar();
      setRightSidebarTab('search');
      setSearchFocusToken((token) => token + 1);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [effectiveActive, openRightSidebar]);

  const pendingSearchRequestRef = useRef(pendingSearchRequest);
  pendingSearchRequestRef.current = pendingSearchRequest;
  const pendingFilesDrawerRequestRef = useRef(pendingFilesDrawerRequest);
  pendingFilesDrawerRequestRef.current = pendingFilesDrawerRequest;

  // Reset right sidebar ephemeral state on channel switch unless switching via an explicit search/files request.
  useEffect(() => {
    const pendingSearch = pendingSearchRequestRef.current;
    const hasIncomingSearch = Boolean(
      pendingSearch && (!pendingSearch.channelId || pendingSearch.channelId === activeChannelId),
    );
    const pendingFiles = pendingFilesDrawerRequestRef.current;
    const hasIncomingFiles = Boolean(
      pendingFiles && (!pendingFiles.channelId || pendingFiles.channelId === activeChannelId),
    );
    if (!hasIncomingSearch) {
      setSearchInitialQuery('');
      setHighlightedMsgUid(null);
    }
    if (!hasIncomingFiles) {
      setAdHocFilesRoot(null);
      setSelectedFilesRootPath(null);
    }
    if (!hasIncomingSearch && !hasIncomingFiles) {
      setDmSidebarOpen(false);
      setRightSidebarTab(isGroupChannel ? 'members' : 'info');
    }
  }, [activeChannelId, isGroupChannel]);

  // Consume cross-component search open requests (e.g. clicking a message hit in left sidebar global search).
  useEffect(() => {
    if (!pendingSearchRequest) return;
    if (pendingSearchRequest.channelId && pendingSearchRequest.channelId !== activeChannelId) {
      return;
    }
    const req = pendingSearchRequest;
    clearChatMessageSearchRequest?.(req.requestId);
    setSearchInitialQuery(req.initialQuery ?? '');
    openRightSidebar();
    setRightSidebarTab('search');
    setSearchFocusToken((token) => token + 1);
  }, [activeChannelId, clearChatMessageSearchRequest, openRightSidebar, pendingSearchRequest]);

  // Single `⋯` topbar button toggles the unified right sidebar open/closed.
  const handleToggleMembersSidebar = useCallback(() => {
    if (membersSidebarOpen) {
      handleCollapseMembersSidebar();
      return;
    }
    setAdHocFilesRoot(null);
    setRightSidebarTab(isGroupChannel ? 'members' : 'info');
    openRightSidebar();
  }, [handleCollapseMembersSidebar, isGroupChannel, membersSidebarOpen, openRightSidebar]);

  const handleOpenProjectFilesRoot = useCallback(
    (target: TaskContextDirectoryTarget) => {
      setAdHocFilesRoot(null);
      openRightSidebar();
      setRightSidebarTab('files');
      setSelectedFilesRootPath(target.path);
    },
    [openRightSidebar],
  );
  const handleOpenAdHocFilesRoot = useCallback(
    (root: ProjectFilesRootItem) => {
      setAdHocFilesRoot(root);
      openRightSidebar();
      setRightSidebarTab('files');
      setSelectedFilesRootPath(root.path);
    },
    [openRightSidebar],
  );
  const handleOpenDmPersonalDir = useCallback(
    (target: { name: string; path: string; nodeId?: string }) => {
      const normalizedNode = normalizePeerId(target.nodeId, selfPeerId);
      const isSamePersonalDirOpen = Boolean(
        membersSidebarOpen
        && rightSidebarTab === 'files'
        && adHocFilesRoot
        && normalizePeerId(adHocFilesRoot.nodeId, selfPeerId) === normalizedNode
        && normalizePathKey(adHocFilesRoot.path) === normalizePathKey(target.path),
      );
      if (isSamePersonalDirOpen) {
        setAdHocFilesRoot(null);
        setRightSidebarTab(isGroupChannel ? 'members' : 'info');
        return;
      }
      handleOpenAdHocFilesRoot({
        id: `personal-dir:${normalizedNode}:${normalizePathKey(target.path)}`,
        kind: 'project-dir',
        label: `${target.name} · 个人目录`,
        path: target.path,
        nodeId: normalizedNode,
      });
    },
    [
      adHocFilesRoot,
      handleOpenAdHocFilesRoot,
      isGroupChannel,
      membersSidebarOpen,
      rightSidebarTab,
      selfPeerId,
    ],
  );
  const handleRightTabChange = useCallback((nextTab: GroupChatRightSidebarTab) => {
    setRightSidebarTab(nextTab);
    if (nextTab === 'members' || nextTab === 'info') {
      setAdHocFilesRoot(null);
    }
    if (nextTab === 'search') {
      setSearchFocusToken((token) => token + 1);
    }
  }, []);
  const handleSelectedFilesRootPathChange = useCallback((nextPath: string | null) => {
    setAdHocFilesRoot(null);
    setSelectedFilesRootPath(nextPath);
  }, []);

  useEffect(() => {
    if (!pendingFilesDrawerRequest) return;
    if (pendingFilesDrawerRequest.channelId && pendingFilesDrawerRequest.channelId !== activeChannelId) {
      return;
    }
    const req = pendingFilesDrawerRequest;
    clearChatFilesDrawerRequest?.(req.requestId);
    if (req.mode === 'project' && isProjectGroup) {
      handleOpenProjectFilesRoot({
        name: req.label,
        path: req.path,
        nodeId: req.nodeId,
        kind: 'project-dir',
      });
    } else {
      handleOpenAdHocFilesRoot({
        id: `adhoc:${req.nodeId}:${normalizePathKey(req.path)}`,
        kind: 'project-dir',
        label: req.label,
        path: req.path,
        nodeId: req.nodeId,
      });
    }
  }, [
    activeChannelId,
    clearChatFilesDrawerRequest,
    handleOpenAdHocFilesRoot,
    handleOpenProjectFilesRoot,
    isProjectGroup,
    pendingFilesDrawerRequest,
  ]);

  const onlineMemberCount = useMemo(
    () =>
      groupSessionMembersByTask(
        members.filter((m) => !isRemoteNodeOffline(m.nodeId, offlineRemoteNodeIds)),
        unassignedTasks.filter((t) => !isRemoteNodeOffline(t.nodeId, offlineRemoteNodeIds)),
        agentAvatarIndex,
      ).onlineSessionCount,
    [agentAvatarIndex, members, offlineRemoteNodeIds, unassignedTasks],
  );

  const isHistoryBrowseMode = Boolean(historyBrowse && historyBrowse.channelId === activeChannelId);
  const displayedMessages = isHistoryBrowseMode && historyBrowse ? historyBrowse.messages : messages;
  const effectiveHasMore = isHistoryBrowseMode && historyBrowse ? historyBrowse.hasMoreBefore : hasMore;
  const effectiveIsLoadingOlder = isHistoryBrowseMode && historyBrowse ? historyBrowse.isLoadingBefore : isLoadingOlder;
  const effectiveLoadOlder = useCallback(
    (targetChId?: string) =>
      isHistoryBrowseMode
        ? (loadHistoryBrowseBefore?.() ?? Promise.resolve())
        : loadOlderMessages(targetChId),
    [isHistoryBrowseMode, loadHistoryBrowseBefore, loadOlderMessages],
  );

  const scroll = useChatScrollAnchor({
    activeChannelId,
    effectiveActive,
    messages: displayedMessages,
    hasMore: effectiveHasMore,
    isLoading,
    isLoadingOlder: effectiveIsLoadingOlder,
    activeChannelUnread: activeChannel.unreadCount ?? 0,
    skipMarkRead: isTransparentAgentDm,
    isHistoryBrowseMode,
    hasMoreAfter: isHistoryBrowseMode ? Boolean(historyBrowse?.hasMoreAfter) : false,
    isLoadingAfter: isHistoryBrowseMode ? Boolean(historyBrowse?.isLoadingAfter) : false,
    loadNewerMessages: loadHistoryBrowseAfter,
    loadOlderMessages: effectiveLoadOlder,
    markRead,
  });

  const handleReturnToLatest = useCallback(() => {
    setHighlightedMsgUid(null);
    exitHistoryBrowse?.();
    scroll.handleJumpToBottom();
  }, [exitHistoryBrowse, scroll]);

  const handleJumpToSearchMessage = useCallback(
    async (msgUid: string) => {
      const ok = await jumpToMessageAround?.(activeChannelId, msgUid);
      if (ok === false) return;
      setHighlightedMsgUid(msgUid);
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = setTimeout(() => {
        setHighlightedMsgUid((prev) => (prev === msgUid ? null : prev));
        highlightTimerRef.current = null;
      }, 3200);
      setTimeout(() => {
        const container = scroll.scrollContainerRef.current;
        if (!container) return;
        const targetEl = container.querySelector<HTMLElement>(
          `[data-msg-uid="${msgUid.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`,
        );
        if (targetEl && typeof targetEl.scrollIntoView === 'function') {
          targetEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      }, 40);
    },
    [activeChannelId, jumpToMessageAround, scroll.scrollContainerRef],
  );

  const searchSenderOptions = useMemo<SearchSenderOption[]>(() => {
    const options: SearchSenderOption[] = [];
    const seen = new Set<string>();
    const push = (label?: string | null) => {
      const trimmed = label?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      options.push({ value: trimmed, label: trimmed });
    };
    for (const p of activeChannel.participants) {
      push(p.label);
    }
    for (const msg of messages) {
      push(msg.senderName);
    }
    return options;
  }, [activeChannel.participants, messages]);

  const composer = useChatComposer({
    activeChannelId,
    activeChannel,
    members,
    unassignedTasks,
    nodes: effectiveMemberNodes,
    agentAvatarIndex,
    isSending,
    isReadOnly: isComposerReadOnly,
    sendMessage,
    onSentInActiveChannel: scroll.snapToBottomAfterSend,
  });

  const chatPanelRootRef = useRef<HTMLElement | null>(null);
  const effectiveActiveRef = useRef(effectiveActive);
  const activeChannelIdRef = useRef(activeChannelId);
  const pendingReturnComposerFocusRef = useRef<{
    channelId: string;
    anchor: number;
    head: number;
    requestedAt: number;
  } | null>(null);
  const [returnComposerFocusSeq, setReturnComposerFocusSeq] = useState(0);

  useLayoutEffect(() => {
    effectiveActiveRef.current = effectiveActive;
    activeChannelIdRef.current = activeChannelId;
  }, [activeChannelId, effectiveActive]);

  useEffect(() => {
    const handleRestoreComposerFocus = (event: Event) => {
      const detail = (
        event as CustomEvent<{ channelId?: unknown; anchor?: unknown; head?: unknown } | undefined>
      ).detail;
      const channelId = typeof detail?.channelId === 'string' ? detail.channelId.trim() : '';
      const anchor =
        typeof detail?.anchor === 'number' && Number.isFinite(detail.anchor) && detail.anchor >= 0
          ? detail.anchor
          : null;
      const head =
        typeof detail?.head === 'number' && Number.isFinite(detail.head) && detail.head >= 0
          ? detail.head
          : null;
      if (!channelId || anchor === null || head === null) return;
      pendingReturnComposerFocusRef.current = {
        channelId,
        anchor,
        head,
        requestedAt: Date.now(),
      };
      setReturnComposerFocusSeq((seq) => seq + 1);
    };
    window.addEventListener(FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT, handleRestoreComposerFocus);
    return () => {
      window.removeEventListener(FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT, handleRestoreComposerFocus);
    };
  }, []);

  // When returning from full-page Project Detail (`返回群聊`), restore composer focus & exact caret
  // without scrolling ONLY if the user was actively editing a non-empty draft before leaving.
  useLayoutEffect(() => {
    const pending = pendingReturnComposerFocusRef.current;
    if (!pending) return undefined;
    if (Date.now() - pending.requestedAt > 3_000) {
      pendingReturnComposerFocusRef.current = null;
      return undefined;
    }
    if (!effectiveActive) return undefined;
    if (activeChannelId !== pending.channelId) return undefined;
    if (isComposerReadOnly) {
      pendingReturnComposerFocusRef.current = null;
      return undefined;
    }

    let cancelled = false;
    let frameId: number | null = null;
    const scheduleFrame = (cb: () => void) => {
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        frameId = window.requestAnimationFrame(() => {
          frameId = null;
          cb();
        });
      }
    };

    const isFocusedOnAnotherChatControl = (editorEl: HTMLElement): boolean => {
      const activeEl = document.activeElement;
      if (!(activeEl instanceof HTMLElement)) return false;
      if (activeEl === document.body || activeEl === document.documentElement) return false;
      if (activeEl === editorEl || editorEl.contains(activeEl)) return false;
      return Boolean(chatPanelRootRef.current?.contains(activeEl));
    };

    const attemptRestore = (remainingRetries: number) => {
      if (cancelled) return;
      if (!effectiveActiveRef.current || activeChannelIdRef.current !== pending.channelId) {
        return;
      }
      const editor = composer.editorRef.current?.getEditor() ?? null;
      const editorEl = editor?.view?.dom ?? null;
      if (!editor || editor.isDestroyed || !editor.isEditable || !editorEl || !editorEl.isConnected) {
        if (remainingRetries > 0) {
          scheduleFrame(() => attemptRestore(remainingRetries - 1));
        } else {
          pendingReturnComposerFocusRef.current = null;
        }
        return;
      }
      if (!serializeComposerDoc(editor.getJSON()).hasContent) {
        pendingReturnComposerFocusRef.current = null;
        return;
      }
      if (isFocusedOnAnotherChatControl(editorEl)) {
        pendingReturnComposerFocusRef.current = null;
        return;
      }

      restoreComposerFocusSnapshot({
        editorEl,
        channelId: pending.channelId,
        anchor: pending.anchor,
        head: pending.head,
      });

      const activeAfter = document.activeElement;
      const isFocusedNow = activeAfter === editorEl || (activeAfter instanceof Node && editorEl.contains(activeAfter));
      if (isFocusedNow) {
        pendingReturnComposerFocusRef.current = null;
        // Guard against a closing Workbench drawer / Dockview focus pass dropping focus back to BODY on the next frame.
        scheduleFrame(() => {
          if (cancelled) return;
          if (!effectiveActiveRef.current || activeChannelIdRef.current !== pending.channelId) return;
          const currentActive = document.activeElement;
          if (
            currentActive
            && currentActive !== document.body
            && currentActive !== document.documentElement
          ) {
            return;
          }
          const latestEditor = composer.editorRef.current?.getEditor() ?? null;
          const latestEl = latestEditor?.view?.dom ?? null;
          if (
            !latestEditor
            || latestEditor.isDestroyed
            || !latestEditor.isEditable
            || !latestEl
            || !latestEl.isConnected
            || !serializeComposerDoc(latestEditor.getJSON()).hasContent
          ) {
            return;
          }
          restoreComposerFocusSnapshot({
            editorEl: latestEl,
            channelId: pending.channelId,
            anchor: pending.anchor,
            head: pending.head,
          });
        });
        return;
      }

      if (remainingRetries > 0) {
        scheduleFrame(() => attemptRestore(remainingRetries - 1));
      } else {
        pendingReturnComposerFocusRef.current = null;
      }
    };

    attemptRestore(4);
    return () => {
      cancelled = true;
      if (frameId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [activeChannelId, composer.editorRef, effectiveActive, isComposerReadOnly, returnComposerFocusSeq]);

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
      setFocusedTask(taskId, normalizePeerId(nodeId));
    },
    [setFocusedTask],
  );

  const handleOpenMemberTerminal = useCallback(
    (session: SessionMemberItem) => {
      const targetNodeId = normalizePeerId(session.nodeId);
      const nodeSnapshot = getNodeTasksAndRepos(targetNodeId);
      const matchedTask = nodeSnapshot.tasks.find((t) => t.id === session.taskId);
      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId: targetNodeId,
          agentId: session.agentId,
          taskId: session.taskId,
          sessionId: session.sessionId,
        },
        agentAvatarIndex,
      );
      const matchedAgent = findMatchingAgentRecord(publishedAgents, {
        nodeId: targetNodeId,
        agentId: session.agentId || authMeta?.id || (!matchedTask ? session.taskId : null),
        sessionId: session.sessionId || authMeta?.sessionId,
        taskId: session.taskId,
        isOwner: session.isOwner,
      });
      // When a registered agent is matched, ALWAYS prefer the authoritative live agent record's
      // current provider & sessionId so a stale member snapshot never resurrects an archived CLI.
      const resolvedSessionId = matchedAgent
        ? (matchedAgent.sessionId?.trim() || null)
        : authMeta
          ? (authMeta.sessionId?.trim() || null)
          : (session.sessionId?.trim() || null);
      const matchedTaskSession = resolvedSessionId
        ? matchedTask?.sessions.find((s) => s.id === resolvedSessionId)
        : undefined;
      const resolvedProvider =
        matchedAgent?.provider
        || authMeta?.provider
        || session.provider
        || matchedTaskSession?.provider
        || null;
      const resolvedCwd =
        matchedAgent?.workspaceDir?.trim()
        || authMeta?.workspaceDir?.trim()
        || undefined;
      const inferredRepoFromCwd = inferRepoNameFromCwd(resolvedCwd, nodeSnapshot.availableRepos);
      const sessionPreferredTarget = resolvedCwd
        ? (inferredRepoFromCwd || resolvedCwd)
        : (session.repos[0] || matchedTask?.repos?.[0]);
      const launchRepoName = resolvedCwd
        ? inferredRepoFromCwd
        : (session.repos[0] || matchedTask?.repos?.[0]);
      const resolvedLabel =
        session.displayName
        || matchedAgent?.name?.trim()
        || authMeta?.name?.trim()
        || session.taskTitle;

      if (resolvedSessionId) {
        workspaceActions.openTaskSession(
          {
            provider: toSupportedProvider(resolvedProvider, 'claude'),
            id: resolvedSessionId,
            label: resolvedLabel,
          },
          sessionPreferredTarget,
          session.taskId,
          targetNodeId,
        );
        return;
      }

      const resolvedAgentId =
        session.agentId?.trim()
        || matchedAgent?.id?.trim()
        || authMeta?.id?.trim()
        || null;
      if (resolvedAgentId) {
        const isCoordinator = Boolean(
          session.isOwner
          || resolvedAgentId === COORDINATOR_TASK_ID
          || matchedAgent?.isCoordinator
          || authMeta?.isCoordinator,
        );
        const activeAgentProject =
          matchedAgent?.projects?.find((proj) => proj.projectStatus !== 'archived')
          ?? matchedAgent?.projects?.[0];
        const launchTaskId = isCoordinator
          ? COORDINATOR_TASK_ID
          : (session.taskId || activeAgentProject?.projectId || authMeta?.primaryProjectId || resolvedAgentId);
        workspaceActions.launchTaskTerminal({
          taskId: launchTaskId,
          ...(launchRepoName ? { repoName: launchRepoName } : {}),
          provider: toSupportedProvider(resolvedProvider, 'agy'),
          nodeId: targetNodeId,
          agentId: resolvedAgentId,
          ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
          label: resolvedLabel,
        });
        return;
      }

      setFocusedTask(session.taskId, targetNodeId);
    },
    [agentAvatarIndex, getNodeTasksAndRepos, publishedAgents, setFocusedTask, workspaceActions],
  );

  const handleOpenMessageTerminal = useCallback(
    (target: OpenMessageTerminalTarget & { agentId?: string | null }) => {
      const targetTaskId = target.taskId?.trim() || target.agentId?.trim() || '';
      if (!targetTaskId) return;
      const targetNodeId = normalizePeerId(target.nodeId);
      const requestedSessionId = target.sessionId?.trim() || null;
      const requestedAgentId = target.agentId?.trim() || null;

      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId: targetNodeId,
          agentId: requestedAgentId,
          taskId: targetTaskId,
          sessionId: requestedSessionId,
        },
        agentAvatarIndex,
      );
      const nodeSnapshot = getNodeTasksAndRepos(targetNodeId);
      const matchedTask = nodeSnapshot.tasks.find((t) => t.id === targetTaskId);
      const matchedAgent = findMatchingAgentRecord(publishedAgents, {
        nodeId: targetNodeId,
        agentId: requestedAgentId || authMeta?.id || (!matchedTask ? targetTaskId : null),
        sessionId: requestedSessionId || authMeta?.sessionId,
        taskId: targetTaskId,
      });
      const authoritativeAgentId = requestedAgentId || matchedAgent?.id?.trim() || authMeta?.id?.trim() || null;

      // Match live member metadata prioritizing the authoritative agentId so clicking a historical
      // message from before an engine switch still resolves the live member's current session/provider.
      const matchedMember = authoritativeAgentId
        ? (
            members.find(
              (m) =>
                normalizePeerId(m.nodeId) === targetNodeId
                && m.agentId?.trim() === authoritativeAgentId
                && Boolean(m.sessionId),
            )
            ?? members.find(
              (m) =>
                normalizePeerId(m.nodeId) === targetNodeId
                && m.agentId?.trim() === authoritativeAgentId,
            )
          )
        : requestedSessionId
          ? (
              members.find(
                (m) =>
                  normalizePeerId(m.nodeId) === targetNodeId
                  && m.taskId === targetTaskId
                  && m.sessionId === requestedSessionId,
              )
              ?? members.find(
                (m) =>
                  normalizePeerId(m.nodeId) === targetNodeId
                  && m.sessionId?.toLowerCase() === requestedSessionId.toLowerCase(),
              )
            )
          : members.find(
              (m) =>
                normalizePeerId(m.nodeId) === targetNodeId
                && m.taskId === targetTaskId
                && m.alive
                && Boolean(m.sessionId),
            ) ?? members.find(
              (m) =>
                normalizePeerId(m.nodeId) === targetNodeId
                && m.taskId === targetTaskId
                && Boolean(m.sessionId),
            );

      const matchedTaskSession = requestedSessionId
        ? matchedTask?.sessions.find((s) => s.id === requestedSessionId)
        : !requestedAgentId
          ? matchedTask?.sessions[0]
          : undefined;

      // When a registered agent is matched, ALWAYS prefer its authoritative live sessionId & provider
      // (even when sessionId is null after switching engines) so old message metadata never revives an archived CLI.
      const resolvedSessionId = matchedAgent
        ? (matchedAgent.sessionId?.trim() || null)
        : authMeta
          ? (authMeta.sessionId?.trim() || null)
          : (
              matchedMember?.sessionId?.trim()
              || requestedSessionId
              || matchedTaskSession?.id
              || null
            );
      const resolvedProvider =
        matchedAgent?.provider
        || authMeta?.provider
        || matchedMember?.provider
        || target.provider
        || matchedTaskSession?.provider
        || null;
      const resolvedCwd =
        matchedAgent?.workspaceDir?.trim()
        || authMeta?.workspaceDir?.trim()
        || undefined;
      const inferredRepoFromCwd = inferRepoNameFromCwd(resolvedCwd, nodeSnapshot.availableRepos);
      const sessionPreferredTarget = resolvedCwd
        ? (inferredRepoFromCwd || resolvedCwd)
        : (matchedMember?.repos?.[0] || matchedTask?.repos?.[0]);
      const launchRepoName = resolvedCwd
        ? inferredRepoFromCwd
        : (matchedMember?.repos?.[0] || matchedTask?.repos?.[0]);
      const resolvedLabel =
        target.label?.trim()
        || matchedAgent?.name?.trim()
        || authMeta?.name?.trim()
        || matchedMember?.sessionLabel?.trim()
        || matchedTaskSession?.label?.trim()
        || matchedTask?.title?.trim()
        || targetTaskId;

      if (resolvedSessionId) {
        workspaceActions.openTaskSession(
          {
            provider: toSupportedProvider(resolvedProvider, 'claude'),
            id: resolvedSessionId,
            label: resolvedLabel,
          },
          sessionPreferredTarget,
          targetTaskId,
          targetNodeId,
        );
        return;
      }

      const resolvedAgentId =
        requestedAgentId
        || matchedAgent?.id?.trim()
        || authMeta?.id?.trim()
        || null;
      if (resolvedAgentId) {
        const isCoordinator = Boolean(
          resolvedAgentId === COORDINATOR_TASK_ID
          || targetTaskId === COORDINATOR_TASK_ID
          || matchedAgent?.isCoordinator
          || authMeta?.isCoordinator,
        );
        const activeAgentProject =
          matchedAgent?.projects?.find((proj) => proj.projectStatus !== 'archived')
          ?? matchedAgent?.projects?.[0];
        const launchTaskId = isCoordinator
          ? COORDINATOR_TASK_ID
          : (activeAgentProject?.projectId || authMeta?.primaryProjectId || targetTaskId || resolvedAgentId);
        workspaceActions.launchTaskTerminal({
          taskId: launchTaskId,
          ...(launchRepoName ? { repoName: launchRepoName } : {}),
          provider: toSupportedProvider(resolvedProvider, 'agy'),
          nodeId: targetNodeId,
          agentId: resolvedAgentId,
          ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
          label: resolvedLabel,
        });
        return;
      }

      setFocusedTask(targetTaskId, targetNodeId);
    },
    [agentAvatarIndex, getNodeTasksAndRepos, members, publishedAgents, setFocusedTask, workspaceActions],
  );

  const ownerSessionLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      const isOwnerMember = member.role === 'owner' || member.taskId === COORDINATOR_TASK_ID;
      const sid = member.sessionId?.trim();
      const label = member.sessionLabel?.trim();
      if (isOwnerMember && sid && label) {
        map.set(`${normalizePeerId(member.nodeId)}:${sid}`, label);
        if (!map.has(sid)) {
          map.set(sid, label);
        }
      }
    }
    return map;
  }, [members]);

  const channelDisplay = useMemo(
    () => resolveChannelDisplay(activeChannel, agentAvatarIndex),
    [activeChannel, agentAvatarIndex],
  );
  const agentParticipants = useMemo(
    () => activeChannel.participants.filter((p) => p.kind !== 'user'),
    [activeChannel.participants],
  );
  const activeProjectAgentParticipants = useMemo(() => {
    if (!isProjectGroup || isArchivedProjectGroup) {
      return agentParticipants;
    }
    return agentParticipants.filter((participant) => {
      const pMeta = participant as typeof participant & { agentId?: string | null };
      const keyParts = participant.key?.trim().startsWith('agent:') ? participant.key.trim().split(':') : [];
      const agentId = pMeta.agentId?.trim() || (keyParts.length === 3 ? keyParts[2]?.trim() || null : null);
      const rawTaskId = participant.taskId?.trim() || participant.key;
      return !isArchivedAgentTarget(
        {
          nodeId: normalizePeerId(participant.nodeId, selfPeerId),
          agentId,
          taskId: rawTaskId,
          sessionId: participant.sessionId,
          key: participant.key,
        },
        agentAvatarIndex,
      );
    });
  }, [agentAvatarIndex, agentParticipants, isArchivedProjectGroup, isProjectGroup, selfPeerId]);
  const projectGroupTarget = useMemo(
    () => (isProjectGroup ? resolveProjectChannelTarget(activeChannel) : null),
    [activeChannel, isProjectGroup],
  );

  // Sync TasksContext focus whenever viewing or switching to a project group so cross-node
  // headers (e.g. a Win project group opened while activeNodeId stays on Mac) hydrate repos and Git badges.
  useEffect(() => {
    if (!effectiveActive || !isProjectGroup || !projectGroupTarget?.taskId) return;
    setFocusedTask(projectGroupTarget.taskId, projectGroupTarget.nodeId);
  }, [effectiveActive, isProjectGroup, projectGroupTarget?.nodeId, projectGroupTarget?.taskId, setFocusedTask]);

  const primaryDmTarget = useMemo<PrimaryDmTargetInfo | null>(() => {
    if (isGroupChannel) return null;
    const primary = channelDisplay.focusAgent;
    const taskId = primary?.taskId?.trim();
    if (!primary || !taskId) return null;
    const isOwner = primary.kind === 'owner' || taskId === COORDINATOR_TASK_ID;
    const nodeId = normalizePeerId(primary.nodeId);
    const primaryKeyParts = primary.key?.trim().startsWith('agent:') ? primary.key.trim().split(':') : [];
    const primaryAgentId =
      (primary as typeof primary & { agentId?: string | null }).agentId?.trim()
      || (primaryKeyParts.length === 3 ? primaryKeyParts[2]?.trim() || null : null);
    const rawSessionId = primary.sessionId?.trim() || null;
    const authMeta = lookupAuthoritativeAgentMeta(
      { nodeId, agentId: primaryAgentId, taskId, sessionId: rawSessionId },
      agentAvatarIndex,
    );
    const sessionId = rawSessionId || authMeta?.sessionId?.trim() || null;
    const nodeTasks = isOwner && isLocalNode(nodeId) && localFridayTask
      ? [localFridayTask]
      : getNodeTasksAndRepos(nodeId).tasks;
    const matchedTask = nodeTasks.find((t) => t.id === taskId) ?? null;
    const matchedSession = sessionId
      ? matchedTask?.sessions.find((s) => s.id === sessionId) ?? null
      : null;
    const matchedMember = sessionId
      ? members.find(
          (m) =>
            normalizePeerId(m.nodeId) === nodeId
            && m.taskId === taskId
            && m.sessionId === sessionId,
        ) ?? null
      : null;
    const authoritativeName = authMeta?.name?.trim() || null;
    const hydratedOwnerLabel =
      isOwner
      && primary.label?.trim()
      && primary.label.trim() !== COORDINATOR_TASK_ID
      && primary.label.trim() !== '星期五'
        ? primary.label.trim()
        : null;
    const resolvedOwnerName = authoritativeName || hydratedOwnerLabel;
    const taskTitle = isOwner
      ? (resolvedOwnerName || '星期五')
      : (matchedTask?.title?.trim() || primary.taskTitle?.trim() || taskId);
    const sessionLabel = sessionId
      ? (resolvedOwnerName
        || matchedSession?.label?.trim()
        || matchedMember?.sessionLabel?.trim()
        || primary.sessionLabel?.trim()
        || sessionId.slice(0, 12))
      : null;
    const provider = matchedSession?.provider ?? (matchedMember?.provider ? toSupportedProvider(matchedMember.provider, 'claude') : null);
    return {
      taskId,
      nodeId,
      sessionId,
      provider,
      isOwner,
      hasAuthoritativeName: Boolean(resolvedOwnerName),
      taskTitle,
      sessionLabel,
      hasExplicitLabel: Boolean(resolvedOwnerName || matchedSession?.label?.trim() || primary.sessionLabel?.trim()),
      hasResolvedTask: Boolean(matchedTask),
    };
  }, [agentAvatarIndex, channelDisplay, getNodeTasksAndRepos, isGroupChannel, localFridayTask, members]);

  const dmPersonalContext = useMemo<DmPersonalContextInfo | null>(() => {
    if (isGroupChannel) return null;
    const candidate =
      channelDisplay.focusAgent
      ?? agentParticipants.find((p) => p.kind !== 'owner' && p.taskId !== COORDINATOR_TASK_ID)
      ?? agentParticipants[0]
      ?? null;
    if (!candidate) return null;
    const taskId = candidate.taskId?.trim() || null;
    const isOwner = candidate.kind === 'owner' || taskId === COORDINATOR_TASK_ID;
    const rawNodeId = normalizePeerId(candidate.nodeId);
    const candidateAgentId = (candidate as typeof candidate & { agentId?: string | null }).agentId?.trim() || null;
    const sessionId = candidate.sessionId?.trim() || null;
    const authMeta = lookupAuthoritativeAgentMeta(
      { nodeId: rawNodeId, agentId: candidateAgentId, taskId, sessionId },
      agentAvatarIndex,
    );
    const workspaceDir =
      authMeta?.workspaceDir?.trim()
      || (isOwner && isLocalNode(rawNodeId) ? localFridayTask?.taskDir?.trim() : null)
      || null;
    if (!workspaceDir) return null;
    const nodeId = normalizePeerId(authMeta?.nodeId || rawNodeId);
    const label =
      authMeta?.name?.trim()
      || (isOwner
        ? (candidate.label?.trim() && candidate.label.trim() !== COORDINATOR_TASK_ID
          ? candidate.label.trim()
          : '星期五')
        : candidate.label?.trim() || taskId || '个人目录');
    return {
      nodeId,
      isRemote: isRemoteNode(nodeId),
      workspaceDir,
      cleanWorkspaceDir: workspaceDir.replace(/[\\/]+$/, ''),
      label,
    };
  }, [agentAvatarIndex, agentParticipants, channelDisplay.focusAgent, isGroupChannel, localFridayTask?.taskDir]);

  const isDmPersonalDirActive = useMemo(() => {
    if (!dmPersonalContext || !adHocFilesRoot || !membersSidebarOpen || rightSidebarTab !== 'files') {
      return false;
    }
    if (normalizePeerId(adHocFilesRoot.nodeId) !== dmPersonalContext.nodeId) return false;
    const normActive = normalizePathKey(adHocFilesRoot.path);
    const normPersonal = normalizePathKey(dmPersonalContext.workspaceDir);
    return Boolean(normPersonal && normActive === normPersonal);
  }, [adHocFilesRoot, dmPersonalContext, membersSidebarOpen, rightSidebarTab]);

  const headerSubtitle = isProjectGroup
    ? isArchivedProjectGroup
      ? `${agentParticipants.length > 0 ? `${agentParticipants.length} 位历史成员 · ` : ''}已结项项目群`
      : `${activeProjectAgentParticipants.length > 0 ? `${activeProjectAgentParticipants.length} 位项目成员 · ` : ''}项目专属群聊`
    : isMainGroup
      ? `${onlineMemberCount} 位在线 · 全员协作总群`
      : isTransparentAgentDm
        ? '员工协作旁观 · 只读模式'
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
      const nid = normalizePeerId(member.nodeId);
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
      if (participant.kind === 'user') continue;
      const pNode = normalizePeerId(participant.nodeId);
      const isOwnerP = participant.kind === 'owner' || participant.taskId === COORDINATOR_TASK_ID;
      const rawLabel = participant.label?.trim() || '';
      const name = isOwnerP
        ? (rawLabel && rawLabel !== COORDINATOR_TASK_ID && rawLabel !== '星期五' ? rawLabel : '')
        : (rawLabel || participant.sessionLabel?.trim() || '');
      if (!name) continue;
      const sid = participant.sessionId?.trim().toLowerCase();
      if (sid) {
        bySession.set(`${pNode}:${sid}`, name);
      }
      const tid = isOwnerP ? COORDINATOR_TASK_ID : participant.taskId?.trim();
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

    const soleDmPeerName = (() => {
      if (isGroupChannel || agentParticipants.length !== 1) return null;
      const sole = agentParticipants[0];
      const isOwnerP = sole.kind === 'owner' || sole.taskId === COORDINATOR_TASK_ID;
      const rawLabel = sole.label?.trim() || '';
      if (isOwnerP) {
        return rawLabel && rawLabel !== COORDINATOR_TASK_ID && rawLabel !== '星期五' ? rawLabel : null;
      }
      return rawLabel || sole.sessionLabel?.trim() || null;
    })();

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
      if (!isProjectGroup && activeChannel.id !== GROUP_MAIN_CHANNEL_ID) {
        return;
      }
      const normalizedAvatar = avatar.trim() ? avatar.trim() : null;
      const response = await api.groupChat.updateChannelAvatar(
        activeChannel.id,
        normalizedAvatar as unknown as string,
      );
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        const message = readApiErrorMessage(payload) || '更新群头像失败';
        throw new Error(message);
      }
      await refreshChannels();
    },
    [activeChannel.id, isProjectGroup, refreshChannels],
  );

  const busyChannelByMember = useMemo(
    () => resolveBusyChannelByMember(channels, members, messagesByChannel),
    [channels, members, messagesByChannel],
  );

  const busyStatus = useMemo(() => {
    if (isArchivedProjectGroup) return null;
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
    if (busyMembers.length === 0) return null;

    const projectChannelIds = new Set<string>();
    const projectChannels: typeof channels = [];
    for (const ch of channels) {
      if (isProjectGroupChannel(ch)) {
        projectChannels.push(ch);
        const target = resolveProjectChannelTarget(ch);
        if (target?.taskId) projectChannelIds.add(target.taskId);
        if (ch.projectId?.trim()) projectChannelIds.add(ch.projectId.trim());
      }
    }

    const doesMemberBelongToAnyProjectChannel = (member: (typeof busyMembers)[number]): boolean => {
      const mNode = normalizePeerId(member.nodeId);
      const mAgentId = member.agentId?.trim() || '';
      const mSession = member.sessionId?.trim().toLowerCase() || '';
      const mTaskId = member.taskId?.trim() || '';
      if (mTaskId && projectChannelIds.has(mTaskId)) return true;
      for (const ch of projectChannels) {
        for (const p of ch.participants) {
          if (p.kind === 'user') continue;
          if (normalizePeerId(p.nodeId) !== mNode) continue;
          const pMeta = p as typeof p & { agentId?: string | null };
          const pAgentId = pMeta.agentId?.trim() || '';
          const pSession = p.sessionId?.trim().toLowerCase() || '';
          if (mAgentId && pAgentId && mAgentId === pAgentId) return true;
          if (mSession && pSession && mSession === pSession) return true;
          if (!pAgentId && !pSession && mTaskId && p.taskId?.trim() === mTaskId) return true;
        }
      }
      return false;
    };

    const toActor = (
      member: (typeof busyMembers)[number],
      matchedParticipant?: (typeof activeChannel.participants)[number] | null,
    ): ComposerBusyActor | null => {
      const nodeId = normalizePeerId(member.nodeId);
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
      const participantLabel = matchedParticipant?.label?.trim() || matchedParticipant?.sessionLabel?.trim() || '';
      const rawSessionLabel = member.sessionLabel?.trim() || '';
      const hasAgentIdentity = Boolean(
        isOwner || authMeta?.name?.trim() || member.agentId?.trim() || participantLabel || rawSessionLabel,
      );
      // R01: Never surface a bare project ID (e.g. ghost task PTY without agent identity) as a person name.
      if (!hasAgentIdentity && member.taskId && projectChannelIds.has(member.taskId.trim())) {
        return null;
      }
      const taskTitle = isOwner ? '星期五' : (member.taskTitle?.trim() || member.taskId);
      const displayName =
        authMeta?.name?.trim()
        || participantLabel
        || formatMentionDisplayName(taskTitle, member.sessionLabel, member.taskId);
      const matchedAgent = findMatchingAgentRecord(publishedAgents, {
        nodeId,
        agentId: member.agentId || authMeta?.id,
        sessionId: member.sessionId || authMeta?.sessionId,
        taskId: member.taskId,
        isOwner,
      });
      const resolvedAgentId = member.agentId?.trim() || matchedAgent?.id?.trim() || authMeta?.id?.trim() || null;
      const resolvedCwd =
        matchedAgent?.workspaceDir?.trim()
        || authMeta?.workspaceDir?.trim()
        || null;
      return {
        key: member.memberId || `${nodeId}:${member.taskId}:${member.sessionId ?? ''}`,
        taskId: member.taskId,
        nodeId,
        agentId: resolvedAgentId,
        sessionId: member.sessionId ?? null,
        provider: member.provider || matchedAgent?.provider || authMeta?.provider || null,
        cwd: resolvedCwd,
        avatarPokemonId:
          authMeta?.avatarPokemonId
          ?? lookupAuthoritativeAvatarPokemonId(
            { nodeId, agentId: resolvedAgentId, taskId: member.taskId, sessionId: member.sessionId },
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
      const items: ComposerBusyActor[] = [];
      for (const member of busyMembers) {
        const attributedChannelId = busyChannelByMember.get(getMemberBusyKey(member));
        // R01: Never leak members attributed to a project group or DM into the main work group status bar.
        if (attributedChannelId && attributedChannelId !== activeChannel.id) {
          continue;
        }
        const isOwner = member.role === 'owner' || member.taskId === COORDINATOR_TASK_ID;
        if (!attributedChannelId && !isOwner && doesMemberBelongToAnyProjectChannel(member)) {
          continue;
        }
        const actor = toActor(member);
        if (!actor || seen.has(actor.key)) continue;
        seen.add(actor.key);
        items.push(actor);
      }
      if (items.length === 0) return null;
      const names = items.map((item) => item.displayName);
      const label =
        items.length <= 2
          ? `${names.join('、')} 正在输入…`
          : `${names.slice(0, 2).join('、')} 等 ${items.length} 位正在输入…`;
      return { items, label };
    }

    if (isProjectGroup) {
      const seen = new Set<string>();
      const items: ComposerBusyActor[] = [];
      for (const participant of agentParticipants) {
        const pNode = normalizePeerId(participant.nodeId);
        const pMeta = participant as typeof participant & { agentId?: string | null };
        const pAgentId = pMeta.agentId?.trim() || null;
        const pSession = participant.sessionId?.trim() || null;
        if (!participant.taskId && !pAgentId && !pSession) continue;
        const found = busyMembers.find((member) => {
          if (normalizePeerId(member.nodeId) !== pNode) return false;
          if (pSession && member.sessionId?.trim()) {
            return member.sessionId.trim().toLowerCase() === pSession.toLowerCase();
          }
          if (pAgentId && member.agentId?.trim()) {
            return member.agentId.trim() === pAgentId;
          }
          if (pSession || pAgentId) return false;
          return Boolean(participant.taskId && member.taskId === participant.taskId);
        });
        if (!found) continue;
        const attributedChannelId = busyChannelByMember.get(getMemberBusyKey(found));
        if (attributedChannelId && attributedChannelId !== activeChannel.id) {
          continue;
        }
        const actor = toActor(found, participant);
        if (!actor || seen.has(actor.key)) continue;
        seen.add(actor.key);
        items.push(actor);
      }
      if (items.length === 0) return null;
      const names = items.map((item) => item.displayName);
      const label =
        items.length <= 2
          ? `${names.join('、')} 正在输入…`
          : `${names.slice(0, 2).join('、')} 等 ${items.length} 位正在输入…`;
      return { items, label };
    }

    // DM channel: surface live busy status directly for any matching busy participant scoped to this channel.
    const matchedItems: ComposerBusyActor[] = [];
    const seen = new Set<string>();
    for (const participant of agentParticipants) {
      const pNode = normalizePeerId(participant.nodeId);
      const pMeta = participant as typeof participant & { agentId?: string | null };
      const pAgentId = pMeta.agentId?.trim() || null;
      const pSession = participant.sessionId?.trim() || null;
      if (!participant.taskId && !pAgentId && !pSession) continue;
      const found = busyMembers.find((member) => {
        if (normalizePeerId(member.nodeId) !== pNode) return false;
        if (pAgentId && member.agentId?.trim()) {
          return member.agentId.trim() === pAgentId;
        }
        if (!participant.taskId || member.taskId !== participant.taskId) {
          return false;
        }
        if (pSession && member.sessionId !== pSession) {
          return false;
        }
        return true;
      });
      if (!found) continue;
      const attributedChannelId = busyChannelByMember.get(getMemberBusyKey(found));
      if (attributedChannelId && attributedChannelId !== activeChannel.id) {
        continue;
      }
      const actor = toActor(found, participant);
      if (!actor || seen.has(actor.key)) continue;
      seen.add(actor.key);
      matchedItems.push(actor);
    }
    if (matchedItems.length === 0) return null;
    const label = isTransparentAgentDm
      ? `${matchedItems.map((item) => item.displayName).join('、')} 正在输入…`
      : '对方正在输入…';
    return { items: matchedItems, label };
  }, [
    activeChannel.id,
    agentAvatarIndex,
    agentParticipants,
    busyChannelByMember,
    channels,
    isArchivedProjectGroup,
    isMainGroup,
    isProjectGroup,
    isTransparentAgentDm,
    members,
  ]);

  const resolvedUserDisplayName = useMemo(() => {
    const isConcrete = (raw?: string | null): raw is string => {
      const trimmed = raw?.trim();
      return Boolean(trimmed && trimmed !== '我' && trimmed !== '你');
    };
    if (isConcrete(participantNameLookup.userDisplayName)) {
      return participantNameLookup.userDisplayName.trim();
    }
    for (const ch of channels) {
      const label = ch.participants.find((p) => p.kind === 'user')?.label;
      if (isConcrete(label)) return label.trim();
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg.senderType === 'user' && isConcrete(msg.senderName)) {
        return msg.senderName.trim();
      }
    }
    return participantNameLookup.userDisplayName;
  }, [channels, messages, participantNameLookup.userDisplayName]);

  const messageMentionContext = useMemo(
    () => ({
      members,
      participants: activeChannel.participants,
      agentAvatarIndex,
      nodes: effectiveMemberNodes,
      userDisplayName: resolvedUserDisplayName,
    }),
    [activeChannel.participants, agentAvatarIndex, effectiveMemberNodes, members, resolvedUserDisplayName],
  );

  const [activePeekingActorKey, setActivePeekingActorKey] = useState<string | null>(null);
  const [quickCardTarget, setQuickCardTarget] = useState<ChatAgentQuickCardTarget | null>(null);
  const [defaultResponderOverrides, setDefaultResponderOverrides] = useState<
    Record<
      string,
      {
        value: GroupChannelDefaultResponder | null;
        baseServerValue: GroupChannelDefaultResponder | null;
        baseChannelRev: number | null;
        baseChannelUpdatedAt: string;
        savedChannelRev: number | null;
        savedChannelUpdatedAt: string;
      }
    >
  >({});
  const [updatingResponderChannelId, setUpdatingResponderChannelId] = useState<string | null>(null);
  const [inlineDeliveryNotice, setInlineDeliveryNotice] = useState<{
    channelId: string;
    status: GroupChatInlineDeliveryStatus;
  } | null>(null);
  const [pendingQueueState, setPendingQueueState] = useState<{
    channelId: string;
    items: GroupPendingQueueItem[];
  }>({ channelId: '', items: [] });
  const queueReqSeqRef = useRef(0);
  const queueSupportedRef = useRef<boolean>(true);
  const queueInFlightMutationsRef = useRef(0);
  const queueGetAbortRef = useRef<AbortController | null>(null);
  const [channelLightbox, setChannelLightbox] = useState<{
    items: LightboxImageItem[];
    initialIndex: number;
    galleryKey: number;
  } | null>(null);
  const channelLightboxSeqRef = useRef(0);

  const activePendingQueueItems = useMemo(
    () => (pendingQueueState.channelId === activeChannelId ? pendingQueueState.items : []),
    [activeChannelId, pendingQueueState.channelId, pendingQueueState.items],
  );

  const activeInlineDeliveryStatus = useMemo(
    () => (inlineDeliveryNotice?.channelId === activeChannelId ? inlineDeliveryNotice.status : null),
    [activeChannelId, inlineDeliveryNotice],
  );

  const serverChannelDefaultResponder = readChannelDefaultResponder(activeChannel);
  const activeChannelRev = (() => {
    const rawRev = (activeChannel as { rev?: unknown }).rev;
    return typeof rawRev === 'number' && Number.isFinite(rawRev) ? rawRev : null;
  })();
  const activeChannelUpdatedAt = typeof activeChannel.updatedAt === 'string' ? activeChannel.updatedAt : '';
  const activeDefaultResponderOverride = useMemo(() => {
    if (!activeChannelId) return undefined;
    const entry = defaultResponderOverrides[activeChannelId];
    if (!entry) return undefined;
    // Once the live channel summary catches up to (or advances past) our save or pre-save snapshot,
    // defer to the authoritative server value so A -> B -> A remote reverts are never masked.
    if (
      entry.savedChannelRev !== null
      && activeChannelRev !== null
      && activeChannelRev >= entry.savedChannelRev
    ) {
      return undefined;
    }
    if (
      entry.baseChannelRev !== null
      && activeChannelRev !== null
      && activeChannelRev > entry.baseChannelRev
    ) {
      return undefined;
    }
    if (
      entry.savedChannelUpdatedAt
      && activeChannelUpdatedAt
      && activeChannelUpdatedAt >= entry.savedChannelUpdatedAt
    ) {
      return undefined;
    }
    if (
      entry.baseChannelUpdatedAt
      && activeChannelUpdatedAt
      && activeChannelUpdatedAt > entry.baseChannelUpdatedAt
    ) {
      return undefined;
    }
    if (
      serverChannelDefaultResponder !== entry.baseServerValue
      && serverChannelDefaultResponder !== entry.value
    ) {
      return undefined;
    }
    return entry.value;
  }, [
    activeChannelId,
    activeChannelRev,
    activeChannelUpdatedAt,
    defaultResponderOverrides,
    serverChannelDefaultResponder,
  ]);

  const hasBusyActorInChannel = Boolean(!isArchivedProjectGroup && !isOwnerOffline && busyStatus);

  const refreshPendingQueueForChannel = useCallback(
    async (channelId: string, externalSignal?: AbortSignal) => {
      if (!channelId || externalSignal?.aborted || queueInFlightMutationsRef.current > 0) return;
      queueGetAbortRef.current?.abort();
      const controller = new AbortController();
      queueGetAbortRef.current = controller;
      const onExternalAbort = () => controller.abort();
      externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
      const reqSeq = ++queueReqSeqRef.current;
      try {
        const res = await fetchChannelPendingQueue(channelId, { signal: controller.signal });
        if (controller.signal.aborted || externalSignal?.aborted) return;
        if (queueReqSeqRef.current !== reqSeq || queueInFlightMutationsRef.current > 0) return;
        if (!res.supported) {
          queueSupportedRef.current = false;
          setPendingQueueState((prev) =>
            prev.channelId === channelId && prev.items.length > 0
              ? { channelId, items: [] }
              : prev,
          );
          return;
        }
        queueSupportedRef.current = true;
        if (!res.ok) return;
        setPendingQueueState({ channelId, items: res.items });
      } finally {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        if (queueGetAbortRef.current === controller) {
          queueGetAbortRef.current = null;
        }
      }
    },
    [],
  );

  // Hydrate pending busy-queue items on active channel switch or when message/busy state changes.
  useEffect(() => {
    if (!effectiveActive || !activeChannelId || isArchivedProjectGroup || isOwnerOffline || isTransparentAgentDm) {
      return undefined;
    }
    const controller = new AbortController();
    void refreshPendingQueueForChannel(activeChannelId, controller.signal);
    return () => controller.abort();
  }, [
    activeChannelId,
    effectiveActive,
    hasBusyActorInChannel,
    isArchivedProjectGroup,
    isOwnerOffline,
    isTransparentAgentDm,
    messages.length,
    refreshPendingQueueForChannel,
  ]);

  // Lightweight 5s visibility-aware poll ONLY while an actor is busy or queued items remain.
  const shouldPollPendingQueue = Boolean(
    effectiveActive
    && activeChannelId
    && !isArchivedProjectGroup
    && !isOwnerOffline
    && !isTransparentAgentDm
    && (hasBusyActorInChannel || activePendingQueueItems.length > 0),
  );
  useEffect(() => {
    if (!shouldPollPendingQueue || typeof window === 'undefined') return undefined;
    const pollController = new AbortController();
    const timer = window.setInterval(() => {
      if (!queueSupportedRef.current) return;
      if (queueInFlightMutationsRef.current > 0) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshPendingQueueForChannel(activeChannelId, pollController.signal);
    }, 5_000);
    return () => {
      window.clearInterval(timer);
      pollController.abort();
    };
  }, [activeChannelId, refreshPendingQueueForChannel, shouldPollPendingQueue]);

  const handleChangeDefaultResponder = useCallback(
    async (nextValue: GroupChannelDefaultResponder | null) => {
      const targetChannelId = activeChannelId;
      if (!targetChannelId || updatingResponderChannelId === targetChannelId) return;
      const baseServerValue = serverChannelDefaultResponder;
      const baseChannelRev = activeChannelRev;
      const baseChannelUpdatedAt = activeChannelUpdatedAt;
      setUpdatingResponderChannelId(targetChannelId);
      setInlineDeliveryNotice((prev) => (prev?.channelId === targetChannelId ? null : prev));
      try {
        const res = await updateChannelDefaultResponder(targetChannelId, nextValue);
        const rawSavedRev = (res.channel as { rev?: unknown } | undefined)?.rev;
        const savedChannelRev = typeof rawSavedRev === 'number' && Number.isFinite(rawSavedRev) ? rawSavedRev : null;
        const savedChannelUpdatedAt = typeof res.channel?.updatedAt === 'string' ? res.channel.updatedAt : '';
        setDefaultResponderOverrides((prev) => ({
          ...prev,
          [targetChannelId]: {
            value: res.defaultResponder,
            baseServerValue,
            baseChannelRev,
            baseChannelUpdatedAt,
            savedChannelRev,
            savedChannelUpdatedAt,
          },
        }));
        void refreshChannels({ silent: true });
      } catch (err) {
        setInlineDeliveryNotice({
          channelId: targetChannelId,
          status: {
            tone: 'error',
            message: err instanceof Error ? err.message : '更新默认响应者失败',
          },
        });
      } finally {
        setUpdatingResponderChannelId((current) => (current === targetChannelId ? null : current));
      }
    },
    [
      activeChannelId,
      activeChannelRev,
      activeChannelUpdatedAt,
      refreshChannels,
      serverChannelDefaultResponder,
      updatingResponderChannelId,
    ],
  );

  const handleEditPendingQueueItem = useCallback(
    async (queueId: string, content: string) => {
      const targetChannelId = activeChannelId;
      if (!targetChannelId) return;
      queueGetAbortRef.current?.abort();
      queueGetAbortRef.current = null;
      queueInFlightMutationsRef.current += 1;
      const reqSeq = ++queueReqSeqRef.current;
      try {
        const updated = await updatePendingQueueItem(targetChannelId, queueId, content);
        if (queueReqSeqRef.current !== reqSeq) return;
        setPendingQueueState((prev) => {
          if (prev.channelId !== targetChannelId) return prev;
          return {
            channelId: targetChannelId,
            items: prev.items.map((item) => (item.queueId === queueId ? updated : item)),
          };
        });
      } finally {
        queueInFlightMutationsRef.current = Math.max(0, queueInFlightMutationsRef.current - 1);
      }
    },
    [activeChannelId],
  );

  const handleDeletePendingQueueItem = useCallback(
    async (queueId: string) => {
      const targetChannelId = activeChannelId;
      if (!targetChannelId) return;
      queueGetAbortRef.current?.abort();
      queueGetAbortRef.current = null;
      queueInFlightMutationsRef.current += 1;
      const reqSeq = ++queueReqSeqRef.current;
      try {
        await deletePendingQueueItem(targetChannelId, queueId);
        if (queueReqSeqRef.current !== reqSeq) return;
        setPendingQueueState((prev) => {
          if (prev.channelId !== targetChannelId) return prev;
          return {
            channelId: targetChannelId,
            items: prev.items.filter((item) => item.queueId !== queueId),
          };
        });
      } finally {
        queueInFlightMutationsRef.current = Math.max(0, queueInFlightMutationsRef.current - 1);
      }
    },
    [activeChannelId],
  );

  const handleSteerPendingQueueItem = useCallback(
    async (queueId: string) => {
      const targetChannelId = activeChannelId;
      if (!targetChannelId) return;
      queueGetAbortRef.current?.abort();
      queueGetAbortRef.current = null;
      queueInFlightMutationsRef.current += 1;
      const reqSeq = ++queueReqSeqRef.current;
      try {
        const res = await steerPendingQueueItem(targetChannelId, queueId);
        if (queueReqSeqRef.current !== reqSeq) return;
        setPendingQueueState((prev) => {
          if (prev.channelId && prev.channelId !== targetChannelId) return prev;
          return {
            channelId: targetChannelId,
            items: res.items,
          };
        });
      } finally {
        queueInFlightMutationsRef.current = Math.max(0, queueInFlightMutationsRef.current - 1);
      }
    },
    [activeChannelId],
  );
  const channelLightboxUserNavigatedRef = useRef(false);

  useEffect(() => {
    setQuickCardTarget(null);
  }, [activeChannelId]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleCompanionState = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          open?: boolean;
          activeNodeId?: string | null;
          activeAgentId?: string | null;
          activeSessionId?: string | null;
          activeTabId?: string | null;
        }>
      ).detail;
      if (!detail || !detail.open) {
        setActivePeekingActorKey(null);
        return;
      }
      if (detail.activeNodeId && detail.activeAgentId) {
        setActivePeekingActorKey(
          `${normalizePeerId(detail.activeNodeId, selfPeerId)}:${detail.activeAgentId}`,
        );
        return;
      }
      if (detail.activeNodeId && detail.activeSessionId) {
        setActivePeekingActorKey(
          `${normalizePeerId(detail.activeNodeId, selfPeerId)}:${detail.activeSessionId}`,
        );
        return;
      }
      setActivePeekingActorKey(detail.activeTabId || null);
    };
    window.addEventListener('friday:companion-terminal-state', handleCompanionState);
    return () => {
      window.removeEventListener('friday:companion-terminal-state', handleCompanionState);
    };
  }, [selfPeerId]);

  const handlePeekBusyActor = useCallback((actor: ComposerBusyActor) => {
    const scopedNodeId = normalizePeerId(actor.nodeId, selfPeerId);
    setActivePeekingActorKey(
      actor.agentId
        ? `${scopedNodeId}:${actor.agentId}`
        : actor.sessionId
          ? `${scopedNodeId}:${actor.sessionId}`
          : actor.key,
    );
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent('friday:open-companion-terminal', {
        detail: {
          nodeId: actor.nodeId,
          taskId: actor.taskId,
          agentId: actor.agentId ?? undefined,
          sessionId: actor.sessionId ?? undefined,
          provider: actor.provider ?? undefined,
          cwd: actor.cwd ?? undefined,
          label: actor.displayName,
          avatarPokemonId: actor.avatarPokemonId ?? undefined,
          focus: false,
        },
      }),
    );
  }, [selfPeerId]);

  const handleOpenMessageAgentQuickCard = useCallback(
    (incoming: ChatAgentQuickCardTarget) => {
      const targetNodeId = normalizePeerId(incoming.nodeId, selfPeerId);
      const targetTaskId = incoming.taskId?.trim() || incoming.agentId?.trim() || '';
      const targetAgentId = incoming.agentId?.trim() || null;
      const returnComposerFocus =
        incoming.returnComposerFocus !== undefined
          ? incoming.returnComposerFocus
          : captureComposerFocusSnapshot(activeChannelId);
      setQuickCardTarget({
        ...incoming,
        nodeId: targetNodeId,
        returnComposerFocus,
        onOpenTerminal: targetTaskId
          ? () =>
              handleOpenMessageTerminal({
                taskId: targetTaskId,
                agentId: targetAgentId,
                nodeId: targetNodeId,
                sessionId: incoming.sessionId ?? null,
                provider: incoming.provider ?? null,
                label: incoming.displayName ?? targetTaskId,
              })
          : undefined,
        onStartDm: () => {
          void startDmChannel({
            ...(targetAgentId ? { toAgentId: targetAgentId } : {}),
            ...(targetAgentId ? { toMemberId: `agent:${targetNodeId}:${targetAgentId}` } : {}),
            ...(targetTaskId ? { toTaskId: targetTaskId } : {}),
            toNodeId: targetNodeId,
            ...(incoming.sessionId ? { toSessionId: incoming.sessionId } : {}),
          });
        },
      });
    },
    [activeChannelId, handleOpenMessageTerminal, selfPeerId, startDmChannel],
  );

  const handleOpenDmHeaderQuickCard = useCallback(() => {
    if (isGroupChannel || isTransparentAgentDm) return;
    const dmPeer = channelDisplay.focusAgent ?? channelDisplay.primaryAgent;
    if (!dmPeer) return;
    const dmNodeId = normalizePeerId(dmPeer.nodeId, selfPeerId);
    const peerMeta = dmPeer as typeof dmPeer & { agentId?: string | null; avatarPokemonId?: number | null };
    const keyParts = dmPeer.key?.trim().startsWith('agent:') ? dmPeer.key.trim().split(':') : [];
    const peerAgentId =
      peerMeta.agentId?.trim()
      || (keyParts.length === 3 ? keyParts[2]?.trim() || null : null);
    const isOwnerPeer = dmPeer.kind === 'owner' || dmPeer.taskId === COORDINATOR_TASK_ID;
    const peerTaskId = dmPeer.taskId?.trim() || (isOwnerPeer ? COORDINATOR_TASK_ID : peerAgentId || '');
    const authMeta = lookupAuthoritativeAgentMeta(
      {
        nodeId: dmNodeId,
        agentId: peerAgentId,
        taskId: isOwnerPeer ? COORDINATOR_TASK_ID : peerTaskId,
        sessionId: dmPeer.sessionId ?? null,
      },
      agentAvatarIndex,
    );
    const resolvedAgentId = peerAgentId || authMeta?.id?.trim() || null;
    handleOpenMessageAgentQuickCard({
      agentId: resolvedAgentId,
      nodeId: dmNodeId,
      taskId: peerTaskId || null,
      sessionId: dmPeer.sessionId ?? authMeta?.sessionId ?? null,
      provider: primaryDmTarget?.provider ?? authMeta?.provider ?? null,
      displayName: authMeta?.name?.trim() || channelDisplay.title,
      avatarPokemonId:
        lookupAuthoritativeAvatarPokemonId(
          {
            nodeId: dmNodeId,
            agentId: resolvedAgentId,
            taskId: isOwnerPeer ? COORDINATOR_TASK_ID : peerTaskId,
            sessionId: dmPeer.sessionId ?? null,
          },
          agentAvatarIndex,
        )
        ?? readAvatarPokemonId(peerMeta),
      isOwner: isOwnerPeer,
    });
  }, [
    agentAvatarIndex,
    channelDisplay.focusAgent,
    channelDisplay.primaryAgent,
    channelDisplay.title,
    handleOpenMessageAgentQuickCard,
    isGroupChannel,
    isTransparentAgentDm,
    primaryDmTarget?.provider,
    selfPeerId,
  ]);

  const isQuickCardCurrentDmTarget = useMemo(() => {
    if (!quickCardTarget || isGroupChannel || isTransparentAgentDm) return false;
    const dmPeer = channelDisplay.focusAgent ?? channelDisplay.primaryAgent;
    if (!dmPeer) return false;
    const dmNodeId = normalizePeerId(dmPeer.nodeId, selfPeerId);
    const cardNodeId = normalizePeerId(quickCardTarget.nodeId, selfPeerId);
    if (dmNodeId !== cardNodeId) return false;
    const peerMeta = dmPeer as typeof dmPeer & { agentId?: string | null };
    const keyParts = dmPeer.key?.trim().startsWith('agent:') ? dmPeer.key.trim().split(':') : [];
    const dmAgentId = peerMeta.agentId?.trim() || (keyParts.length === 3 ? keyParts[2]?.trim() || null : null);
    const cardAgentId = quickCardTarget.agentId?.trim() || null;
    if (dmAgentId && cardAgentId) return dmAgentId === cardAgentId;
    if (dmPeer.sessionId && quickCardTarget.sessionId) {
      return dmPeer.sessionId.trim() === quickCardTarget.sessionId.trim();
    }
    return Boolean(dmPeer.taskId && quickCardTarget.taskId && dmPeer.taskId === quickCardTarget.taskId);
  }, [
    channelDisplay.focusAgent,
    channelDisplay.primaryAgent,
    isGroupChannel,
    isTransparentAgentDm,
    quickCardTarget,
    selfPeerId,
  ]);

  const activePendingOutgoing = useMemo(
    () => (isHistoryBrowseMode ? [] : (pendingOutgoingByChannel?.[activeChannelId] ?? [])),
    [activeChannelId, isHistoryBrowseMode, pendingOutgoingByChannel],
  );

  const handlePreviewChannelImage = useCallback(
    (clicked: { src: string; filename: string; key: string; msgUid: string }) => {
      const seq = ++channelLightboxSeqRef.current;
      channelLightboxUserNavigatedRef.current = false;
      // Show clicked image immediately with zero perceived latency, then hydrate full channel gallery.
      setChannelLightbox({
        items: [{ src: clicked.src, filename: clicked.filename }],
        initialIndex: 0,
        galleryKey: seq * 2,
      });
      const descriptors = extractChannelImageDescriptors(displayedMessages, handleResolveArtifact);
      if (descriptors.length <= 1) return;
      void resolveLightboxGalleryFromDescriptors(descriptors, clicked).then((gallery) => {
        if (channelLightboxSeqRef.current !== seq || channelLightboxUserNavigatedRef.current) return;
        setChannelLightbox((prev) => (prev ? { ...gallery, galleryKey: seq * 2 + 1 } : null));
      });
    },
    [displayedMessages, handleResolveArtifact],
  );

  const pendingLightboxGallery = useMemo(() => {
    if (!composer.previewPendingImage) return null;
    const items: LightboxImageItem[] = composer.pendingImages
      .filter((img) => Boolean(img.previewUrl))
      .map((img) => ({ src: img.previewUrl, filename: img.name }));
    if (items.length === 0) {
      return {
        items: [
          {
            src: composer.previewPendingImage.src,
            filename: composer.previewPendingImage.filename,
          },
        ],
        initialIndex: 0,
      };
    }
    const idx = items.findIndex((item) => item.src === composer.previewPendingImage?.src);
    return {
      items,
      initialIndex: idx >= 0 ? idx : 0,
    };
  }, [composer.pendingImages, composer.previewPendingImage]);

  const handleRefreshMembersAndChannels = useCallback(() => {
    void refreshMembers();
    void refreshChannels();
  }, [refreshChannels, refreshMembers]);

  const handleMentionMember = useCallback(
    (session: SessionMemberItem) => {
      const nodeId = normalizePeerId(session.nodeId);
      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId,
          agentId: session.agentId,
          taskId: session.taskId,
          sessionId: session.sessionId,
        },
        agentAvatarIndex,
      );
      const mentionId = resolvePreferredStructuredMentionId({
        nodeId,
        taskId: session.taskId,
        agentId: session.agentId,
        memberId: session.memberId,
        sessionId: session.sessionId,
        authMeta,
      });
      const nodeTag = resolveNodeMachineBadge(nodeId, session.nodeName, effectiveMemberNodes);
      const avatarPokemonId =
        lookupAuthoritativeAvatarPokemonId(
          {
            nodeId,
            agentId: session.agentId,
            taskId: session.taskId,
            sessionId: session.sessionId,
          },
          agentAvatarIndex,
        )
        ?? authMeta?.avatarPokemonId
        ?? null;
      composer.insertMentionIntoComposer({
        id: mentionId,
        label: authMeta?.name?.trim() || session.displayName || session.taskTitle || session.taskId,
        nodeTag,
        nodeId,
        taskId: session.taskId,
        sessionId: session.sessionId ?? authMeta?.sessionId ?? null,
        avatarPokemonId,
        isOwner: Boolean(session.isOwner),
        isAll: false,
      });
    },
    [agentAvatarIndex, composer, effectiveMemberNodes],
  );

  if (!activeChannelId) {
    return (
      <section data-testid="group-chat-panel" className="flex h-full items-center justify-center text-sm text-muted-foreground">
        请选择会话，或搜索已隐藏的会话
      </section>
    );
  }

  return (
    <section
      ref={chatPanelRootRef}
      data-testid="group-chat-panel"
      aria-label="FRIDAY 聊天工作区"
      className="relative flex h-full w-full overflow-hidden bg-[var(--surface-chat)] text-foreground"
    >
      <div className="flex min-w-0 flex-1 flex-col bg-[var(--surface-chat)]">
        <GroupChatHeader
          activeChannel={activeChannel}
          activeChannelId={activeChannelId}
          channelDisplay={channelDisplay}
          headerSubtitle={headerSubtitle}
          groupMemberCount={isProjectGroup ? activeProjectAgentParticipants.length : onlineMemberCount}
          members={members}
          nodes={effectiveMemberNodes}
          agentAvatarIndex={agentAvatarIndex}
          busyChannelByMember={busyChannelByMember}
          isProjectGroup={isProjectGroup}
          isArchivedProjectGroup={isArchivedProjectGroup}
          isOwnerOffline={isOwnerOffline}
          isGroupChannel={isGroupChannel}
          isTransparentAgentDm={isTransparentAgentDm}
          membersSidebarOpen={membersSidebarOpen}
          connectionStatus={connectionStatus}
          primaryDmTarget={primaryDmTarget}
          onOpenProjectAvatarPicker={() => setProjectAvatarPickerOpen(true)}
          onOpenDmAgentQuickCard={
            !isGroupChannel && !isTransparentAgentDm
              ? handleOpenDmHeaderQuickCard
              : undefined
          }
          onRefreshMembersAndChannels={handleRefreshMembersAndChannels}
          onToggleMembersSidebar={handleToggleMembersSidebar}
          onResumeAutoWakeup={resumeAutoWakeup}
          suppressInlineStatusBanner
        />

        <GroupChatInlineStatusBanner
          activeChannel={activeChannel}
          activeChannelId={activeChannelId}
          onResumeAutoWakeup={resumeAutoWakeup}
          deliveryStatus={activeInlineDeliveryStatus}
          onDismissDeliveryStatus={() =>
            setInlineDeliveryNotice((prev) => (prev?.channelId === activeChannelId ? null : prev))
          }
        />

        {isHistoryBrowseMode && (
          <div
            data-testid="chat-history-browse-banner"
            className="flex items-center justify-between gap-2 border-b border-[#E6CFA0] bg-[#FFF4D8] px-4 py-1.5 text-xs text-[var(--gba-gold-text,#975800)] dark:border-[#FFD16A]/30 dark:bg-[#FFD16A]/10"
          >
            <span className="inline-flex items-center gap-1.5">
              <History className="h-3.5 w-3.5 shrink-0" />
              <span>正在浏览历史消息上下文（已暂停自动滚底）</span>
            </span>
            <button
              type="button"
              data-testid="chat-history-banner-return-latest"
              onClick={handleReturnToLatest}
              className="rounded border border-[#E6CFA0] bg-white/85 px-2 py-0.5 text-[11px] font-medium text-[var(--gba-gold-text,#975800)] transition-colors hover:bg-white dark:border-[#FFD16A]/35 dark:bg-[#FFD16A]/15 dark:hover:bg-[#FFD16A]/25"
            >
              返回最新
            </button>
          </div>
        )}

        <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={scroll.scrollContainerRef}
            onScroll={scroll.handleScroll}
            onWheel={scroll.markUserScrollIntent}
            onTouchMove={scroll.markUserScrollIntent}
            onPointerDown={scroll.handleMessageListPointerDown}
            onKeyDown={scroll.handleMessageListKeyDown}
            data-testid="group-chat-message-list"
            className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden bg-[var(--surface-chat)] px-5 py-4 sm:px-7"
          >
            <div ref={scroll.messageListInnerRef} className="flex w-full flex-col gap-3.5">
              <div ref={scroll.topSentinelRef} aria-hidden="true" className="h-px w-full shrink-0" />

              {effectiveIsLoadingOlder ? (
                <div
                  data-testid="group-chat-loading-older"
                  role="status"
                  className="flex items-center justify-center gap-1.5 py-1.5 text-[11px] text-muted-foreground"
                >
                  <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                  <span>加载更早消息…</span>
                </div>
              ) : !effectiveHasMore && displayedMessages.length >= ALL_HISTORY_HINT_MIN_COUNT ? (
                <div
                  data-testid="group-chat-history-end"
                  className="flex items-center justify-center py-1 text-[11px] text-muted-foreground/65"
                >
                  <span>已加载全部历史消息</span>
                </div>
              ) : null}

              {isLoading && displayedMessages.length === 0 && activePendingOutgoing.length === 0 ? (
                <div className="flex h-40 items-center justify-center gap-2 text-xs text-muted-foreground">
                  <PixelBusyMatrix className="h-3 w-3 shrink-0" />
                  <span>正在加载消息…</span>
                </div>
              ) : displayedMessages.length === 0 && activePendingOutgoing.length === 0 ? (
                <div className="friday-gba-card flex h-44 flex-col items-center justify-center gap-1.5 px-6 text-center">
                  <p className="text-[13px] font-medium text-foreground">
                    {isProjectGroup
                      ? '项目群暂无消息'
                      : isMainGroup
                        ? '工作群暂无消息'
                        : `与 ${channelDisplay.title} 暂无消息`}
                  </p>
                  <p className="max-w-md text-xs text-muted-foreground">
                    {isProjectGroup
                      ? '输入 @ 可精准提及本项目群成员'
                      : isMainGroup
                        ? '输入 @ 可提及总控或任意成员'
                        : '在下方输入消息即可开始沟通'}
                  </p>
                </div>
              ) : (
                displayedMessages.map((message, index) => {
                  const prev = index > 0 ? displayedMessages[index - 1] : null;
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
                  const dividerLabel = showTimeDivider ? formatTimeDivider(message.createdAt, index === 0) : '';

                  return (
                    <Fragment key={message.msgUid}>
                      {dividerLabel && (
                        <div
                          data-testid="group-time-divider"
                          className="flex justify-center py-1.5"
                        >
                          <span className="text-[11px] font-normal tabular-nums text-muted-foreground/55">
                            {dividerLabel}
                          </span>
                        </div>
                      )}
                      <GroupChatMessageCard
                        message={message}
                        grouped={grouped}
                        hideSenderName={!isGroupChannel && !isTransparentAgentDm}
                        ownerSessionLabel={
                          message.senderType === 'owner' && message.sessionId
                            ? (
                                ownerSessionLabelById.get(`${normalizePeerId(message.nodeId)}:${message.sessionId}`)
                                ?? ownerSessionLabelById.get(message.sessionId)
                                ?? null
                              )
                            : null
                        }
                        participantNameFallback={
                          (() => {
                            if (message.senderType === 'user') {
                              return participantNameLookup.userDisplayName;
                            }
                            if (message.senderType === 'system') {
                              return null;
                            }
                            const msgNode = normalizePeerId(message.nodeId);
                            const msgSid = message.sessionId?.trim().toLowerCase();
                            if (msgSid) {
                              const bySession = participantNameLookup.bySession.get(`${msgNode}:${msgSid}`);
                              if (bySession) return bySession;
                            }
                            const msgTask = message.senderType === 'owner' ? COORDINATOR_TASK_ID : message.taskId?.trim();
                            if (msgTask) {
                              const byTask = participantNameLookup.byTask.get(`${msgNode}:${msgTask}`);
                              if (byTask) return byTask;
                            }
                            return participantNameLookup.soleDmPeerName;
                          })()
                        }
                        senderAvatarPokemonId={
                          (() => {
                            const msgNode = normalizePeerId(message.nodeId);
                            const msgTask = message.senderType === 'owner' ? COORDINATOR_TASK_ID : message.taskId?.trim();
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
                            const msgNode = normalizePeerId(message.nodeId);
                            const msgTask = message.senderType === 'owner' ? COORDINATOR_TASK_ID : message.taskId?.trim();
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
                        mentionContext={messageMentionContext}
                        resolveArtifact={handleResolveArtifact}
                        onOpenArtifact={handleOpenArtifact}
                        onFocusTask={handleFocusTask}
                        onStartDirectMessage={startDmChannel}
                        onOpenTerminal={(target) =>
                          handleOpenMessageTerminal({
                            ...target,
                            agentId: message.agentId ?? null,
                          })
                        }
                        onOpenAgentQuickCard={handleOpenMessageAgentQuickCard}
                        readOnly={isComposerReadOnly}
                        onQuoteMessage={isComposerReadOnly ? undefined : composer.setReplyQuote}
                        onDeleteMessage={
                          isComposerReadOnly || !deleteMessage
                            ? undefined
                            : (msgUid) => deleteMessage(msgUid, activeChannelId)
                        }
                        onMentionSender={isComposerReadOnly ? undefined : composer.insertMentionIntoComposer}
                        onPreviewImage={handlePreviewChannelImage}
                        highlighted={highlightedMsgUid === message.msgUid}
                      />
                    </Fragment>
                  );
                })
              )}

              {activePendingOutgoing.map((pendingEntry) => {
                const pendingMsg: GroupMessage = {
                  sortKey: `pending:${pendingEntry.clientMsgId}`,
                  msgUid: pendingEntry.clientMsgId,
                  channelId: pendingEntry.channelId,
                  senderType: 'user',
                  senderName: resolvedUserDisplayName || '我',
                  nodeId: selfPeerId,
                  nodeName: '本机',
                  taskId: null,
                  taskTitle: null,
                  sessionId: null,
                  provider: null,
                  kind: 'chat',
                  background: null,
                  conclusion: null,
                  content: pendingEntry.content,
                  artifacts: pendingEntry.artifacts,
                  mentions: pendingEntry.mentions,
                  needsUserAttention: false,
                  createdAt: pendingEntry.createdAt,
                };
                return (
                  <GroupChatMessageCard
                    key={pendingEntry.clientMsgId}
                    message={pendingMsg}
                    grouped={false}
                    hideSenderName
                    mentionContext={messageMentionContext}
                    resolveArtifact={handleResolveArtifact}
                    onOpenArtifact={handleOpenArtifact}
                    onFocusTask={handleFocusTask}
                    readOnly
                    deliveryState={{
                      status: pendingEntry.status,
                      errorMessage: pendingEntry.errorMessage,
                      onRetry: retryPendingMessage
                        ? () => {
                            void retryPendingMessage(pendingEntry.channelId, pendingEntry.clientMsgId);
                          }
                        : undefined,
                      onDismiss: dismissPendingMessage
                        ? () => dismissPendingMessage(pendingEntry.channelId, pendingEntry.clientMsgId)
                        : undefined,
                    }}
                  />
                );
              })}

              {isHistoryBrowseMode && historyBrowse?.isLoadingAfter && (
                <div
                  data-testid="group-chat-loading-newer"
                  role="status"
                  className="flex items-center justify-center gap-1.5 py-1.5 text-[11px] text-muted-foreground"
                >
                  <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                  <span>加载后续消息…</span>
                </div>
              )}
            </div>
          </div>

          {(isHistoryBrowseMode || scroll.isAwayFromBottom || scroll.pendingNewCount > 0) && (
            <button
              type="button"
              data-testid="group-chat-scroll-to-bottom"
              onClick={isHistoryBrowseMode ? handleReturnToLatest : scroll.handleJumpToBottom}
              className={`absolute bottom-4 right-5 z-20 inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium shadow-md backdrop-blur-md transition-all hover:-translate-y-0.5 sm:right-6 ${
                isHistoryBrowseMode || scroll.pendingNewCount > 0
                  ? 'border-primary/40 bg-primary text-primary-foreground shadow-primary/20 hover:opacity-95'
                  : 'border-border/75 bg-card/95 text-foreground hover:border-primary/40 hover:text-primary'
              }`}
            >
              <ArrowDown className="h-3.5 w-3.5 shrink-0" />
              <span>
                {isHistoryBrowseMode
                  ? '回到底部最新'
                  : scroll.pendingNewCount > 0
                    ? `${scroll.pendingNewCount} 条新消息`
                    : '回到底部'}
              </span>
            </button>
          )}
        </div>

        {!isTransparentAgentDm && activePendingQueueItems.length > 0 && (
          <GroupChatPendingQueueBar
            key={activeChannelId}
            items={activePendingQueueItems}
            readOnly={isComposerReadOnly}
            onEditItem={handleEditPendingQueueItem}
            onDeleteItem={handleDeletePendingQueueItem}
            onSteerItem={handleSteerPendingQueueItem}
          />
        )}

        <GroupChatComposer
          activeChannel={activeChannel}
          channelDisplay={channelDisplay}
          members={members}
          nodes={effectiveMemberNodes}
          agentAvatarIndex={agentAvatarIndex}
          busyChannelByMember={busyChannelByMember}
          busyStatus={isArchivedProjectGroup || isOwnerOffline ? null : busyStatus}
          activePeekingActorKey={activePeekingActorKey}
          onPeekActor={handlePeekBusyActor}
          isProjectGroup={isProjectGroup}
          isArchivedProjectGroup={isArchivedProjectGroup}
          isOwnerOffline={isOwnerOffline}
          isTransparentAgentDm={isTransparentAgentDm}
          defaultResponderOverride={activeDefaultResponderOverride}
          isUpdatingDefaultResponder={updatingResponderChannelId === activeChannelId}
          onChangeDefaultResponder={isProjectGroup ? handleChangeDefaultResponder : undefined}
          isReadOnly={isComposerReadOnly}
          readOnlyReason={composerReadOnlyReason}
          errorBannerMessage={composer.uploadError || error}
          noticeBanner={sendNotice?.channelId === activeChannelId ? sendNotice : null}
          onDismissNotice={clearSendNotice}
          activeDraft={composer.activeDraftEntry}
          replyQuote={composer.replyQuote}
          onClearReplyQuote={composer.clearReplyQuote}
          pendingImages={composer.pendingImages}
          isDraggingImages={composer.isDraggingImages}
          isSending={isSending}
          canSendMessage={composer.canSendMessage}
          allMentionCandidates={composer.allMentionCandidates}
          mentionMenuOpen={composer.mentionMenuOpen}
          visibleMentionCandidates={composer.visibleMentionCandidates}
          safeMentionIndex={composer.safeMentionIndex}
          editorSyncVersion={composer.editorSyncVersion}
          editorRef={composer.editorRef}
          fileInputRef={composer.fileInputRef}
          extractImageFiles={composer.extractImageFiles}
          onDocChange={composer.handleDocChange}
          onSuggestionStateChange={composer.handleSuggestionStateChange}
          onHighlightMention={composer.handleHighlightMention}
          onSelectMention={composer.handleSelectMentionCandidate}
          onPasteImages={composer.handlePasteImages}
          onDropImages={composer.handleDropImages}
          onComposerDragOver={composer.handleComposerDragOver}
          onComposerDragLeave={composer.handleComposerDragLeave}
          onComposerDrop={composer.handleComposerDrop}
          onFileInputChange={composer.handleFileInputChange}
          onPreviewPendingImage={composer.openPreviewPendingImage}
          onRemovePendingImage={composer.handleRemovePendingImage}
          onSend={() => {
            if (isHistoryBrowseMode) {
              exitHistoryBrowse?.();
            }
            void composer.handleSend();
          }}
        />
      </div>

      {membersSidebarOpen && (
        <GroupChatMembersSidebar
          activeChannel={activeChannel}
          channelTitle={channelDisplay.title}
          members={members}
          unassignedTasks={unassignedTasks}
          nodes={effectiveMemberNodes}
          agentAvatarIndex={agentAvatarIndex}
          agentParticipants={agentParticipants}
          isLoading={isLoadingMembers}
          isOwnerOffline={isOwnerOffline}
          isActiveDmPinned={isActiveDmPinned}
          dmPersonalContext={dmPersonalContext}
          isDmPersonalDirActive={isDmPersonalDirActive}
          onStartDm={startDmChannel}
          onOpenTerminal={handleOpenMemberTerminal}
          onOpenMessageTerminal={handleOpenMessageTerminal}
          onOpenAgentQuickCard={(incoming) =>
            setQuickCardTarget({
              ...incoming,
              returnComposerFocus:
                incoming.returnComposerFocus !== undefined
                  ? incoming.returnComposerFocus
                  : captureComposerFocusSnapshot(activeChannelId),
            })
          }
          onToggleChannelPin={toggleChannelPin}
          onToggleRepoDrawer={handleOpenDmPersonalDir}
          onOpenProjectAvatarPicker={() => setProjectAvatarPickerOpen(true)}
          onMentionMember={isComposerReadOnly ? undefined : handleMentionMember}
          onFocusTask={handleFocusTask}
          onCollapse={handleCollapseMembersSidebar}
          activeTab={rightSidebarTab}
          onActiveTabChange={handleRightTabChange}
          selectedFilesRootPath={selectedFilesRootPath}
          onSelectedFilesRootPathChange={handleSelectedFilesRootPathChange}
          onInsertFileReference={isComposerReadOnly ? undefined : composer.insertTextIntoComposer}
          onOpenTaskFile={workspaceActions.openTaskFile}
          onOpenProjectFilesRoot={handleOpenProjectFilesRoot}
          onOpenAdHocFilesRoot={handleOpenAdHocFilesRoot}
          adHocFilesRoot={adHocFilesRoot}
          searchInitialQuery={searchInitialQuery}
          searchFocusToken={searchFocusToken}
          searchSenderOptions={searchSenderOptions}
          mentionContext={messageMentionContext}
          onJumpToSearchMessage={handleJumpToSearchMessage}
          isPanelActive={effectiveActive}
          isComposerReadOnly={isComposerReadOnly}
        />
      )}

      {channelLightbox && (
        <ImageLightboxModal
          key={channelLightbox.galleryKey}
          items={channelLightbox.items}
          initialIndex={channelLightbox.initialIndex}
          onIndexChange={() => {
            channelLightboxUserNavigatedRef.current = true;
          }}
          onClose={() => {
            channelLightboxSeqRef.current += 1;
            setChannelLightbox(null);
          }}
        />
      )}

      {pendingLightboxGallery && (
        <ImageLightboxModal
          items={pendingLightboxGallery.items}
          initialIndex={pendingLightboxGallery.initialIndex}
          onClose={composer.closePreviewPendingImage}
        />
      )}

      {(isProjectGroup || activeChannel.id === GROUP_MAIN_CHANNEL_ID) && projectAvatarPickerOpen && (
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

      {quickCardTarget && (
        <ChatAgentQuickCard
          target={quickCardTarget}
          activeChannelId={activeChannelId}
          isCurrentDirectDmTarget={isQuickCardCurrentDmTarget}
          members={members}
          nodes={effectiveMemberNodes}
          agentAvatarIndex={agentAvatarIndex}
          onClose={() => setQuickCardTarget(null)}
        />
      )}
    </section>
  );
});

/** Backward-compatible export alias preserved for existing imports. */
export const GroupChatSidebar = GroupChatPanel;

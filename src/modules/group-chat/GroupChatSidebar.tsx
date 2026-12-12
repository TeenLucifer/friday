import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  GROUP_MAIN_CHANNEL_ID,
  useGroupChat,
} from '@/modules/group-chat/context/GroupChatContext';
import {
  readAvatarPokemonId,
  readChannelAvatar,
} from '@/modules/group-chat/GroupChatAvatar';
import { GroupChatChannelSidebar } from '@/modules/group-chat/GroupChatChannelSidebar';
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
import {
  GroupChatSearchPanel,
  type SearchSenderOption,
} from '@/modules/group-chat/GroupChatSearchPanel';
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
  ImageLightboxModal,
  PixelBusyMatrix,
  PixelDinoMark,
} from '@/shared/ui';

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

function inferRepoNameFromCwd(
  cwd: string | undefined,
  availableRepos: readonly { name: string }[],
): string | undefined {
  if (!cwd) return undefined;
  const normalized = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return undefined;
  const leaf = normalized.split('/').pop() || '';
  if (!leaf) return undefined;
  return availableRepos.some((repo) => repo.name === leaf) ? leaf : undefined;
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
    sendNotice,
    clearSendNotice,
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

  // Mobile-only slide-over channel drawer (desktop hosts GroupChatChannelSidebar inside the main left sidebar).
  const [mobileChannelsOpen, setMobileChannelsOpen] = useState(false);
  // Controls the universal avatar picker modal when clicking the project group header avatar.
  const [projectAvatarPickerOpen, setProjectAvatarPickerOpen] = useState(false);
  // Tracks whether the viewport is narrow (<768px) so the right members sidebar auto-collapses and opens as an overlay drawer.
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(readIsNarrowViewport);
  // Controls the overlay members drawer on narrow viewports without clobbering the desktop collapse preference.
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
  const [membersSidebarCollapsed, setMembersSidebarCollapsed] = useState<boolean>(
    readStoredMembersSidebarCollapsed,
  );
  const [rightSidebarTab, setRightSidebarTab] = useState<GroupChatRightSidebarTab>('members');
  const [selectedFilesRootPath, setSelectedFilesRootPath] = useState<string | null>(null);
  const [adHocFilesRoot, setAdHocFilesRoot] = useState<ProjectFilesRootItem | null>(null);
  const [searchPanelOpen, setSearchPanelOpen] = useState(false);
  const [searchInitialQuery, setSearchInitialQuery] = useState('');
  const [searchFocusToken, setSearchFocusToken] = useState(0);
  const [highlightedMsgUid, setHighlightedMsgUid] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    },
    [],
  );

  // Cmd/Ctrl+F opens in-chat search when chat panel is active, while strictly never hijacking
  // .xterm terminals, CodeMirror editors, form inputs, dialogs, or already-handled events.
  useEffect(() => {
    if (!effectiveActive) return undefined;
    const isBlockedFocusTarget = (el: HTMLElement | null): boolean => {
      if (!el) return false;
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      return Boolean(el.closest?.('.xterm, [role="dialog"], .cm-editor'));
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
      setSearchPanelOpen(true);
      setSearchFocusToken((token) => token + 1);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [effectiveActive]);

  const pendingSearchRequestRef = useRef(pendingSearchRequest);
  pendingSearchRequestRef.current = pendingSearchRequest;

  // Reset/close search panel on channel switch unless switching via an explicit sidebar global search hit.
  useEffect(() => {
    const pendingReq = pendingSearchRequestRef.current;
    if (pendingReq && (!pendingReq.channelId || pendingReq.channelId === activeChannelId)) {
      return;
    }
    setSearchPanelOpen(false);
    setSearchInitialQuery('');
    setHighlightedMsgUid(null);
  }, [activeChannelId]);

  // Consume cross-component search open requests (e.g. clicking a message hit in left sidebar global search).
  useEffect(() => {
    if (!pendingSearchRequest) return;
    if (pendingSearchRequest.channelId && pendingSearchRequest.channelId !== activeChannelId) {
      return;
    }
    const req = pendingSearchRequest;
    clearChatMessageSearchRequest?.(req.requestId);
    setSearchInitialQuery(req.initialQuery ?? '');
    setSearchPanelOpen(true);
    setSearchFocusToken((token) => token + 1);
  }, [activeChannelId, clearChatMessageSearchRequest, pendingSearchRequest]);
  const handleToggleMembersSidebar = useCallback(() => {
    if (isNarrowViewport) {
      setNarrowMembersOpen((prev) => !prev);
      return;
    }
    setMembersSidebarCollapsed((prev) => {
      const next = !prev;
      writeStoredMembersSidebarCollapsed(next);
      return next;
    });
  }, [isNarrowViewport]);
  const handleCollapseMembersSidebar = useCallback(() => {
    setAdHocFilesRoot(null);
    if (isNarrowViewport) {
      setNarrowMembersOpen(false);
      return;
    }
    setMembersSidebarCollapsed(true);
    writeStoredMembersSidebarCollapsed(true);
  }, [isNarrowViewport]);
  const handleOpenProjectFilesRoot = useCallback(
    (target: TaskContextDirectoryTarget) => {
      setAdHocFilesRoot(null);
      if (isNarrowViewport) {
        setNarrowMembersOpen(true);
      } else {
        setMembersSidebarCollapsed(false);
        writeStoredMembersSidebarCollapsed(false);
      }
      setRightSidebarTab('files');
      setSelectedFilesRootPath(target.path);
    },
    [isNarrowViewport],
  );
  const handleOpenAdHocFilesRoot = useCallback(
    (root: ProjectFilesRootItem) => {
      setAdHocFilesRoot(root);
      if (isNarrowViewport) {
        setNarrowMembersOpen(true);
      } else {
        setMembersSidebarCollapsed(false);
        writeStoredMembersSidebarCollapsed(false);
      }
      setRightSidebarTab('files');
      setSelectedFilesRootPath(root.path);
    },
    [isNarrowViewport],
  );
  const handleOpenDmPersonalDir = useCallback(
    (target: { name: string; path: string; nodeId?: string }) => {
      const normalizedNode = normalizePeerId(target.nodeId, selfPeerId);
      handleOpenAdHocFilesRoot({
        id: `personal-dir:${normalizedNode}:${normalizePathKey(target.path)}`,
        kind: 'project-dir',
        label: `${target.name} · 个人目录`,
        path: target.path,
        nodeId: normalizedNode,
      });
    },
    [handleOpenAdHocFilesRoot, selfPeerId],
  );
  const handleRightTabChange = useCallback((nextTab: GroupChatRightSidebarTab) => {
    setRightSidebarTab(nextTab);
    if (nextTab === 'members') {
      setAdHocFilesRoot(null);
    }
  }, []);
  const handleSelectedFilesRootPathChange = useCallback((nextPath: string | null) => {
    setAdHocFilesRoot(null);
    setSelectedFilesRootPath(nextPath);
  }, []);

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
  const hasRightFilesDrawer = Boolean(adHocFilesRoot);
  const membersSidebarOpen = (isGroupChannel || hasRightFilesDrawer)
    && (isNarrowViewport ? narrowMembersOpen : !membersSidebarCollapsed);

  const pendingFilesDrawerRequestRef = useRef(pendingFilesDrawerRequest);
  pendingFilesDrawerRequestRef.current = pendingFilesDrawerRequest;

  useEffect(() => {
    const pendingReq = pendingFilesDrawerRequestRef.current;
    if (pendingReq && (!pendingReq.channelId || pendingReq.channelId === activeChannelId)) {
      return;
    }
    setAdHocFilesRoot(null);
    setSelectedFilesRootPath(null);
    if (!isProjectGroup) {
      setRightSidebarTab('members');
    }
  }, [activeChannelId, isProjectGroup]);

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

  const handleSelectChannel = useCallback(
    (channelId: string) => {
      composer.resetComposerTransientState();
      scroll.resetScrollOnChannelSwitch();
      setMobileChannelsOpen(false);
      setNarrowMembersOpen(false);
      setProjectAvatarPickerOpen(false);
      setSearchPanelOpen(false);
      setSearchInitialQuery('');
      setHighlightedMsgUid(null);
      selectChannel(channelId);
    },
    [composer, scroll, selectChannel],
  );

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
        agentId: session.agentId || authMeta?.id,
        sessionId: session.sessionId || authMeta?.sessionId,
        taskId: session.taskId,
        isOwner: session.isOwner,
      });
      const nodeSnapshot = getNodeTasksAndRepos(targetNodeId);
      const matchedTask = nodeSnapshot.tasks.find((t) => t.id === session.taskId);
      const resolvedSessionId =
        session.sessionId?.trim()
        || authMeta?.sessionId?.trim()
        || matchedAgent?.sessionId?.trim()
        || null;
      const matchedTaskSession = resolvedSessionId
        ? matchedTask?.sessions.find((s) => s.id === resolvedSessionId)
        : undefined;
      const resolvedProvider =
        session.provider
        || matchedAgent?.provider
        || authMeta?.provider
        || matchedTaskSession?.provider
        || null;
      const resolvedCwd =
        matchedAgent?.launchCwd?.trim()
        || matchedAgent?.workspaceDir?.trim()
        || authMeta?.workspaceDir?.trim()
        || undefined;
      const resolvedRepo =
        session.repos[0]
        || matchedTask?.repos?.[0]
        || inferRepoNameFromCwd(resolvedCwd, nodeSnapshot.availableRepos);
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
          resolvedRepo,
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
          || matchedAgent?.role?.trim() === '总控'
          || authMeta?.role?.trim() === '总控',
        );
        const activeAgentProject =
          matchedAgent?.projects?.find((proj) => proj.projectStatus !== 'archived')
          ?? matchedAgent?.projects?.[0];
        const launchTaskId = isCoordinator
          ? COORDINATOR_TASK_ID
          : (session.taskId || activeAgentProject?.projectId || authMeta?.primaryProjectId || resolvedAgentId);
        workspaceActions.launchTaskTerminal({
          taskId: launchTaskId,
          ...(resolvedRepo ? { repoName: resolvedRepo } : {}),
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

      // Match live member metadata first so we pick the exact provider, repo, and label.
      const matchedMember = requestedSessionId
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
        : requestedAgentId
          ? members.find(
              (m) =>
                normalizePeerId(m.nodeId) === targetNodeId
                && m.agentId?.trim() === requestedAgentId
                && Boolean(m.sessionId),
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
        sessionId: requestedSessionId || matchedMember?.sessionId || authMeta?.sessionId,
        taskId: targetTaskId,
      });
      const matchedTaskSession = requestedSessionId
        ? matchedTask?.sessions.find((s) => s.id === requestedSessionId)
        : !requestedAgentId
          ? matchedTask?.sessions[0]
          : undefined;

      const resolvedSessionId =
        requestedSessionId
        || matchedMember?.sessionId
        || authMeta?.sessionId
        || matchedAgent?.sessionId
        || matchedTaskSession?.id
        || null;
      const resolvedProvider =
        target.provider
        || matchedMember?.provider
        || matchedAgent?.provider
        || authMeta?.provider
        || matchedTaskSession?.provider
        || null;
      const resolvedCwd =
        matchedAgent?.launchCwd?.trim()
        || matchedAgent?.workspaceDir?.trim()
        || authMeta?.workspaceDir?.trim()
        || undefined;
      const resolvedRepo =
        matchedMember?.repos?.[0]
        || matchedTask?.repos?.[0]
        || inferRepoNameFromCwd(resolvedCwd, nodeSnapshot.availableRepos);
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
          resolvedRepo,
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
          || matchedAgent?.role?.trim() === '总控'
          || authMeta?.role?.trim() === '总控',
        );
        const activeAgentProject =
          matchedAgent?.projects?.find((proj) => proj.projectStatus !== 'archived')
          ?? matchedAgent?.projects?.[0];
        const launchTaskId = isCoordinator
          ? COORDINATOR_TASK_ID
          : (activeAgentProject?.projectId || authMeta?.primaryProjectId || targetTaskId || resolvedAgentId);
        workspaceActions.launchTaskTerminal({
          taskId: launchTaskId,
          ...(resolvedRepo ? { repoName: resolvedRepo } : {}),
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
  const projectGroupTarget = useMemo(
    () => (isProjectGroup ? resolveProjectChannelTarget(activeChannel) : null),
    [activeChannel, isProjectGroup],
  );

  const activeProjectFilesPath = useMemo(() => {
    if (!isProjectGroup || !membersSidebarOpen || rightSidebarTab !== 'files') return null;
    if (selectedFilesRootPath) return selectedFilesRootPath;
    if (!projectGroupTarget) return null;
    const { tasks: nodeTasks } = getNodeTasksAndRepos(projectGroupTarget.nodeId);
    return nodeTasks.find((task) => task.id === projectGroupTarget.taskId)?.taskDir ?? null;
  }, [
    getNodeTasksAndRepos,
    isProjectGroup,
    membersSidebarOpen,
    projectGroupTarget,
    rightSidebarTab,
    selectedFilesRootPath,
  ]);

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
      : `${agentParticipants.length > 0 ? `${agentParticipants.length} 位项目成员 · ` : ''}项目专属群聊`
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
      return {
        key: member.memberId || `${nodeId}:${member.taskId}:${member.sessionId ?? ''}`,
        taskId: member.taskId,
        nodeId,
        sessionId: member.sessionId ?? null,
        avatarPokemonId:
          authMeta?.avatarPokemonId
          ?? lookupAuthoritativeAvatarPokemonId(
            { nodeId, agentId: member.agentId, taskId: member.taskId, sessionId: member.sessionId },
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
          ? `${names.join('、')} 正在处理中…`
          : `${names.slice(0, 2).join('、')} 等 ${items.length} 位正在处理中…`;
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
          ? `${names.join('、')} 正在处理中…`
          : `${names.slice(0, 2).join('、')} 等 ${items.length} 位正在处理中…`;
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
      ? `${matchedItems.map((item) => item.displayName).join('、')} 正在处理中…`
      : '对方正在处理中…';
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
              nodes={effectiveMemberNodes}
              agentAvatarIndex={agentAvatarIndex}
              onlineMemberCount={onlineMemberCount}
              messagesByChannel={messagesByChannel}
              draftsByChannel={composer.draftsByChannel}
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
        <GroupChatHeader
          activeChannel={activeChannel}
          activeChannelId={activeChannelId}
          channelDisplay={channelDisplay}
          headerSubtitle={headerSubtitle}
          members={members}
          nodes={effectiveMemberNodes}
          agentAvatarIndex={agentAvatarIndex}
          busyChannelByMember={busyChannelByMember}
          agentParticipants={agentParticipants}
          isProjectGroup={isProjectGroup}
          isArchivedProjectGroup={isArchivedProjectGroup}
          isOwnerOffline={isOwnerOffline}
          isGroupChannel={isGroupChannel}
          isTransparentAgentDm={isTransparentAgentDm}
          isActiveDmPinned={isActiveDmPinned}
          membersSidebarOpen={membersSidebarOpen}
          mobileChannelsOpen={mobileChannelsOpen}
          connectionStatus={connectionStatus}
          projectGroupTarget={projectGroupTarget}
          primaryDmTarget={primaryDmTarget}
          dmPersonalContext={dmPersonalContext}
          isDmPersonalDirActive={isDmPersonalDirActive}
          onToggleMobileChannels={() => setMobileChannelsOpen((prev) => !prev)}
          onOpenProjectAvatarPicker={() => setProjectAvatarPickerOpen(true)}
          onRefreshMembersAndChannels={handleRefreshMembersAndChannels}
          onToggleRepoDrawer={handleOpenDmPersonalDir}
          onOpenTaskFile={workspaceActions.openTaskFile}
          onToggleMembersSidebar={handleToggleMembersSidebar}
          onToggleChannelPin={toggleChannelPin}
          onOpenMessageTerminal={handleOpenMessageTerminal}
          onResumeAutoWakeup={resumeAutoWakeup}
          onOpenProjectFilesRoot={handleOpenProjectFilesRoot}
          activeProjectFilesPath={activeProjectFilesPath}
          searchPanelOpen={searchPanelOpen}
          onToggleSearchPanel={() => {
            setSearchPanelOpen((prev) => {
              const next = !prev;
              if (next) {
                setSearchFocusToken((token) => token + 1);
              }
              return next;
            });
          }}
        />

        {isHistoryBrowseMode && (
          <div
            data-testid="chat-history-browse-banner"
            className="flex items-center justify-between gap-2 border-b border-amber-500/35 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-900 dark:text-amber-200"
          >
            <span className="inline-flex items-center gap-1.5">
              <History className="h-3.5 w-3.5 shrink-0" />
              <span>正在浏览历史消息上下文（已暂停自动滚底）</span>
            </span>
            <button
              type="button"
              data-testid="chat-history-banner-return-latest"
              onClick={handleReturnToLatest}
              className="rounded border border-amber-600/40 bg-background/90 px-2 py-0.5 text-[11px] font-medium text-amber-900 transition-colors hover:bg-amber-500/15 dark:border-amber-400/40 dark:text-amber-100"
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
            className="friday-pixel-grid min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-3 sm:px-6 sm:py-4"
          >
            <div ref={scroll.messageListInnerRef} className="flex w-full flex-col gap-3">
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

              {isLoading && displayedMessages.length === 0 ? (
                <div className="flex h-40 items-center justify-center gap-2 text-xs text-muted-foreground">
                  <PixelBusyMatrix className="h-3 w-3 shrink-0" />
                  <span>正在加载消息…</span>
                </div>
              ) : displayedMessages.length === 0 ? (
                <div className="flex h-52 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/70 bg-card/40 px-6 text-center">
                  <PixelDinoMark className="h-7 w-auto text-muted-foreground/30" />
                  <p className="text-[13px] font-medium text-foreground">
                    {isProjectGroup
                      ? '项目群暂无消息'
                      : isMainGroup
                        ? '工作群暂无消息'
                        : `与 ${channelDisplay.title} 暂无消息`}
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
                  const dividerLabel = showTimeDivider ? formatTimeDivider(message.createdAt) : '';

                  return (
                    <Fragment key={message.msgUid}>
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
                        onQuoteMessage={isComposerReadOnly ? undefined : composer.setReplyQuote}
                        onMentionSender={isComposerReadOnly ? undefined : composer.insertMentionIntoComposer}
                        highlighted={highlightedMsgUid === message.msgUid}
                      />
                    </Fragment>
                  );
                })
              )}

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

        <GroupChatComposer
          activeChannel={activeChannel}
          channelDisplay={channelDisplay}
          members={members}
          agentAvatarIndex={agentAvatarIndex}
          busyChannelByMember={busyChannelByMember}
          busyStatus={busyStatus}
          isProjectGroup={isProjectGroup}
          isMainGroup={isMainGroup}
          isTransparentAgentDm={isTransparentAgentDm}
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
          onTriggerAtMention={composer.triggerAtMentionPicker}
          onSend={() => {
            if (isHistoryBrowseMode) {
              exitHistoryBrowse?.();
            }
            void composer.handleSend();
          }}
        />
      </div>

      {searchPanelOpen && (
        isNarrowViewport ? (
          <div
            data-testid="mobile-chat-search-drawer"
            className="fixed inset-0 z-40 flex justify-end md:hidden"
          >
            <div
              aria-hidden="true"
              onClick={() => setSearchPanelOpen(false)}
              className="absolute inset-0 bg-black/45 backdrop-blur-[1px]"
            />
            <div className="relative z-10 flex h-full max-w-[90vw] bg-card shadow-2xl">
              <GroupChatSearchPanel
                open
                channelId={activeChannelId}
                channelTitle={channelDisplay.title}
                initialQuery={searchInitialQuery}
                focusToken={searchFocusToken}
                senderOptions={searchSenderOptions}
                mentionContext={messageMentionContext}
                onJumpToMessage={handleJumpToSearchMessage}
                onClose={() => setSearchPanelOpen(false)}
              />
            </div>
          </div>
        ) : (
          <GroupChatSearchPanel
            open
            channelId={activeChannelId}
            channelTitle={channelDisplay.title}
            initialQuery={searchInitialQuery}
            focusToken={searchFocusToken}
            senderOptions={searchSenderOptions}
            mentionContext={messageMentionContext}
            onJumpToMessage={handleJumpToSearchMessage}
            onClose={() => setSearchPanelOpen(false)}
          />
        )
      )}

      {membersSidebarOpen && !searchPanelOpen && (
        isNarrowViewport ? (
          <div
            data-testid="mobile-chat-members-drawer"
            className="fixed inset-0 z-40 flex justify-end md:hidden"
          >
            <div
              aria-hidden="true"
              data-testid="mobile-chat-members-backdrop"
              onClick={handleCollapseMembersSidebar}
              className="absolute inset-0 bg-black/45 backdrop-blur-[1px]"
            />
            <div className="relative z-10 flex h-full max-w-[82vw] bg-card shadow-2xl">
              <GroupChatMembersSidebar
                activeChannel={activeChannel}
                members={members}
                unassignedTasks={unassignedTasks}
                nodes={effectiveMemberNodes}
                agentAvatarIndex={agentAvatarIndex}
                isLoading={isLoadingMembers}
                onStartDm={startDmChannel}
                onOpenTerminal={handleOpenMemberTerminal}
                onMentionMember={isComposerReadOnly ? undefined : handleMentionMember}
                onFocusTask={handleFocusTask}
                onCollapse={handleCollapseMembersSidebar}
                activeTab={rightSidebarTab}
                onActiveTabChange={handleRightTabChange}
                selectedFilesRootPath={selectedFilesRootPath}
                onSelectedFilesRootPathChange={handleSelectedFilesRootPathChange}
                onInsertFileReference={isComposerReadOnly ? undefined : composer.insertTextIntoComposer}
                onOpenTaskFile={workspaceActions.openTaskFile}
                onOpenAdHocFilesRoot={handleOpenAdHocFilesRoot}
                adHocFilesRoot={adHocFilesRoot}
                isPanelActive={effectiveActive}
                isComposerReadOnly={isComposerReadOnly}
              />
            </div>
          </div>
        ) : (
          <GroupChatMembersSidebar
            activeChannel={activeChannel}
            members={members}
            unassignedTasks={unassignedTasks}
            nodes={effectiveMemberNodes}
            agentAvatarIndex={agentAvatarIndex}
            isLoading={isLoadingMembers}
            onStartDm={startDmChannel}
            onOpenTerminal={handleOpenMemberTerminal}
            onMentionMember={isComposerReadOnly ? undefined : handleMentionMember}
            onFocusTask={handleFocusTask}
            onCollapse={handleCollapseMembersSidebar}
            activeTab={rightSidebarTab}
            onActiveTabChange={handleRightTabChange}
            selectedFilesRootPath={selectedFilesRootPath}
            onSelectedFilesRootPathChange={handleSelectedFilesRootPathChange}
            onInsertFileReference={isComposerReadOnly ? undefined : composer.insertTextIntoComposer}
            onOpenTaskFile={workspaceActions.openTaskFile}
            onOpenAdHocFilesRoot={handleOpenAdHocFilesRoot}
            adHocFilesRoot={adHocFilesRoot}
            isPanelActive={effectiveActive}
            isComposerReadOnly={isComposerReadOnly}
          />
        )
      )}

      {composer.previewPendingImage && (
        <ImageLightboxModal
          src={composer.previewPendingImage.src}
          filename={composer.previewPendingImage.filename}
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
    </section>
  );
});

/** Backward-compatible export alias preserved for existing imports. */
export const GroupChatSidebar = GroupChatPanel;

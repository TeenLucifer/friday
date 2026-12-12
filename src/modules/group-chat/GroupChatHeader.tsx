import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Eye,
  FileText,
  Folder,
  MoreHorizontal,
  Play,
  Search,
  Sparkles,
  Users,
  WifiOff,
} from 'lucide-react';

import type { AgentAvatarIndex } from '@/modules/group-chat/agentAvatarIndex';
import {
  formatOwnerDisplayName,
  resolveParticipantStatus,
  type ChannelDisplayInfo,
} from '@/modules/group-chat/channelDisplay';
import { GroupChannelAvatar } from '@/modules/group-chat/GroupChatAvatar';
import type { ComposerBusyStatus } from '@/modules/group-chat/GroupChatComposer';
import type { GroupChatRightSidebarTab } from '@/modules/group-chat/GroupChatMembersSidebar';
import type { OpenMessageTerminalTarget } from '@/modules/group-chat/GroupChatMessageCard';
import {
  buildOfflineRemoteNodeIdSet,
  isRemoteNodeOffline,
  resolveNodeMachineBadge,
} from '@/modules/group-chat/structuredMentions';
import { SessionInlineRenameControl } from '@/modules/tasks';
import { COORDINATOR_TASK_ID, getCurrentSelfPeerId, isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelParticipant,
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  LLMProvider,
} from '@/shared/types';
import {
  PixelBusyMatrix,
  PixelPinIcon,
  PixelPinOffIcon,
  PixelTerminalIcon,
} from '@/shared/ui';

export type PrimaryDmTargetInfo = {
  taskId: string;
  nodeId: string;
  sessionId: string | null;
  provider: LLMProvider | null;
  isOwner: boolean;
  hasAuthoritativeName?: boolean;
  taskTitle: string;
  sessionLabel: string | null;
  hasExplicitLabel: boolean;
  hasResolvedTask: boolean;
};

export type DmPersonalContextInfo = {
  nodeId: string;
  isRemote: boolean;
  workspaceDir: string;
  cleanWorkspaceDir: string;
  label: string;
};

function extractParticipantAgentId(participant: GroupChannelParticipant): string | null {
  const explicit = (participant as GroupChannelParticipant & { agentId?: string | null }).agentId?.trim();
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

export type GroupChatHeaderProps = {
  activeChannel: GroupChannelSummary;
  activeChannelId: string;
  channelDisplay: ChannelDisplayInfo;
  headerSubtitle: string;
  /** Optional live typing/busy status surfaced directly beneath the channel title. */
  busyStatus?: ComposerBusyStatus | null;
  /** Optional subtle member count displayed beside group channel titles. */
  groupMemberCount?: number | null;
  members: readonly GroupMemberRecord[];
  nodes?: readonly GroupMemberNodeStatus[];
  agentAvatarIndex: AgentAvatarIndex;
  busyChannelByMember: ReadonlyMap<string, string>;
  agentParticipants: readonly GroupChannelParticipant[];
  isProjectGroup: boolean;
  isArchivedProjectGroup: boolean;
  isOwnerOffline?: boolean;
  isGroupChannel: boolean;
  isTransparentAgentDm: boolean;
  isActiveDmPinned: boolean;
  membersSidebarOpen: boolean;
  rightSidebarTab?: GroupChatRightSidebarTab;
  mobileChannelsOpen: boolean;
  connectionStatus: 'connecting' | 'connected' | 'disconnected';
  projectGroupTarget: { taskId: string; nodeId: string } | null;
  primaryDmTarget: PrimaryDmTargetInfo | null;
  dmPersonalContext: DmPersonalContextInfo | null;
  isDmPersonalDirActive: boolean;
  onToggleMobileChannels: () => void;
  onOpenProjectAvatarPicker: () => void;
  onRefreshMembersAndChannels: () => void;
  onToggleRepoDrawer: (target: { name: string; path: string; nodeId?: string }) => void;
  onOpenTaskFile: (filePath: string, nodeId: string) => void;
  onToggleMembersSidebar: () => void;
  onToggleFilesSidebar?: () => void;
  onToggleChannelPin: (channelId: string) => void;
  onOpenMessageTerminal: (target: OpenMessageTerminalTarget & { agentId?: string | null }) => void;
  onResumeAutoWakeup?: (channelId: string) => Promise<unknown>;
  searchPanelOpen?: boolean;
  onToggleSearchPanel?: () => void;
};

const ICON_BTN_BASE =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-45';
const ICON_BTN_IDLE =
  'text-muted-foreground hover:bg-black/[0.05] hover:text-foreground dark:hover:bg-white/[0.07]';
const ICON_BTN_ACTIVE =
  'bg-black/[0.07] text-foreground dark:bg-white/[0.10]';

/** Minimal modern IM top channel bar: avatar/title + inline typing subtitle on the left, borderless icon controls & `⋯` popover on the right. */
export function GroupChatHeader({
  activeChannel,
  activeChannelId,
  channelDisplay,
  headerSubtitle,
  busyStatus = null,
  groupMemberCount = null,
  members,
  nodes = [],
  agentAvatarIndex,
  busyChannelByMember,
  agentParticipants,
  isProjectGroup,
  isArchivedProjectGroup,
  isOwnerOffline = false,
  isGroupChannel,
  isTransparentAgentDm,
  isActiveDmPinned,
  membersSidebarOpen,
  rightSidebarTab = 'members',
  connectionStatus,
  projectGroupTarget,
  primaryDmTarget,
  dmPersonalContext,
  isDmPersonalDirActive,
  onOpenProjectAvatarPicker,
  onRefreshMembersAndChannels,
  onToggleRepoDrawer,
  onOpenTaskFile,
  onToggleMembersSidebar,
  onToggleFilesSidebar,
  onToggleChannelPin,
  onOpenMessageTerminal,
  onResumeAutoWakeup,
  searchPanelOpen = false,
  onToggleSearchPanel,
}: GroupChatHeaderProps) {
  const dmPeer = !isGroupChannel ? (channelDisplay.focusAgent ?? channelDisplay.primaryAgent) : null;
  const dmPeerNodeId = dmPeer ? normalizePeerId(dmPeer.nodeId) : null;
  const dmPeerIsOwner = Boolean(dmPeer && (dmPeer.kind === 'owner' || dmPeer.taskId === COORDINATOR_TASK_ID));
  const offlineRemoteNodeIds = buildOfflineRemoteNodeIdSet(nodes);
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
  const isAvatarEditLocked = isProjectGroup && (isOwnerOffline || isArchivedProjectGroup);
  const canEditChannelAvatar = (isProjectGroup || activeChannel.id === 'group') && !isAvatarEditLocked;
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [isResumingAutoWake, setIsResumingAutoWake] = useState(false);
  const [resumeAutoWakeError, setResumeAutoWakeError] = useState<string | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMoreMenuOpen(false);
    setIsResumingAutoWake(false);
    setResumeAutoWakeError(null);
  }, [activeChannelId]);

  const isAutoWakePaused = Boolean(activeChannel.autoWakePausedAt);
  const handleResumeAutoWakeup = async () => {
    if (!onResumeAutoWakeup || isResumingAutoWake) return;
    setIsResumingAutoWake(true);
    setResumeAutoWakeError(null);
    try {
      await onResumeAutoWakeup(activeChannelId);
    } catch (err) {
      setResumeAutoWakeError(err instanceof Error ? err.message : '恢复自动唤醒失败');
    } finally {
      setIsResumingAutoWake(false);
    }
  };

  useEffect(() => {
    if (!moreMenuOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [moreMenuOpen]);

  const hasMultipleNodes = nodes.length > 1
    || new Set(members.map((member) => normalizePeerId(member.nodeId))).size > 1;
  const dmHeaderNodeBadge = dmPeer && dmPeerNodeId
    ? resolveNodeMachineBadge(dmPeerNodeId, dmPeer.nodeName, nodes)
    : null;
  const showDmHeaderNodeBadge = Boolean(
    dmHeaderNodeBadge
    && dmPeerNodeId
    && (!isLocalNode(dmPeerNodeId) || (dmPeerIsOwner && hasMultipleNodes)),
  );

  const canShowProjectFilesButton = Boolean(isProjectGroup && projectGroupTarget && onToggleFilesSidebar);
  const canShowDmFilesButton = Boolean(!isGroupChannel && dmPersonalContext);
  const isFilesIconActive = canShowProjectFilesButton
    ? membersSidebarOpen && rightSidebarTab === 'files' && !searchPanelOpen
    : isDmPersonalDirActive && !searchPanelOpen;
  const isMembersIconActive = isGroupChannel && membersSidebarOpen && rightSidebarTab === 'members' && !searchPanelOpen;

  const terminalParticipants = !isGroupChannel
    ? agentParticipants.filter((participant) => Boolean(participant.taskId || extractParticipantAgentId(participant)))
    : [];
  const hasMoreMenuItems = Boolean(
    !isGroupChannel
    || canShowProjectFilesButton
    || canEditChannelAvatar,
  );

  const isDmPeerBusy = Boolean(
    !isGroupChannel
    && !isOwnerOffline
    && !busyStatus
    && (
      (channelDisplay.primaryAgent && resolveParticipantStatus(channelDisplay.primaryAgent, members) === 'busy')
      || (isTransparentAgentDm && channelDisplay.secondaryAgent && resolveParticipantStatus(channelDisplay.secondaryAgent, members) === 'busy')
    ),
  );
  const effectiveBusyLabel = busyStatus?.label ?? (isDmPeerBusy ? (isTransparentAgentDm ? '正在输入…' : '对方正在输入…') : null);
  const showLiveTypingSubtitle = Boolean(effectiveBusyLabel && !isArchivedProjectGroup && !isOwnerOffline);

  return (
    <div className="shrink-0">
      <header className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-5">
        <div className="flex min-w-0 shrink items-center gap-3">
          {isProjectGroup || activeChannel.id === 'group' ? (
            <button
              type="button"
              data-testid="project-group-avatar-trigger"
              disabled={isAvatarEditLocked}
              title={
                isAvatarEditLocked
                  ? isOwnerOffline
                    ? '所属节点当前离线，仅支持只读查看'
                    : '已结项项目群仅支持只读查看'
                  : isProjectGroup
                    ? '点击更换项目群头像'
                    : '点击更换群头像'
              }
              aria-label={isProjectGroup ? '更换项目群头像' : '更换群头像'}
              onClick={() => {
                if (isAvatarEditLocked) return;
                onOpenProjectAvatarPicker();
              }}
              className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-lg p-0.5 transition-transform hover:scale-105 hover:bg-black/[0.04] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-65 disabled:hover:scale-100 disabled:hover:bg-transparent dark:hover:bg-white/[0.06]"
            >
              <GroupChannelAvatar
                channel={activeChannel}
                members={members}
                agentAvatarIndex={agentAvatarIndex}
                busyChannelByMember={busyChannelByMember}
                size="sm"
                dimmed={isArchivedProjectGroup || isOwnerOffline}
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
                  className="flex min-w-0 items-center text-[15px] font-semibold leading-tight tracking-tight text-foreground"
                >
                  {primaryDmTarget.isOwner
                    && !primaryDmTarget.hasAuthoritativeName
                    && primaryDmTarget.sessionLabel.trim() !== primaryDmTarget.taskTitle.trim()
                    && !/^星期五(?:\s*[·-]|$)/.test(primaryDmTarget.sessionLabel.trim()) && (
                    <span className="max-w-[140px] shrink-0 truncate">
                      {primaryDmTarget.taskTitle}
                      {' · '}
                    </span>
                  )}
                  {isOwnerOffline ? (
                    <span
                      data-testid="chat-header-session-rename-readonly"
                      title="所属节点当前离线，暂不支持重命名会话"
                      className="truncate px-0.5 py-0 text-[15px] font-semibold text-foreground/85"
                    >
                      {primaryDmTarget.isOwner
                        && !primaryDmTarget.hasAuthoritativeName
                        && /^星期五\s*[·-]/.test(primaryDmTarget.sessionLabel.trim())
                        ? formatOwnerDisplayName(primaryDmTarget.sessionLabel)
                        : primaryDmTarget.sessionLabel}
                    </span>
                  ) : (
                    <SessionInlineRenameControl
                      taskId={primaryDmTarget.taskId}
                      nodeId={primaryDmTarget.nodeId}
                      sessionId={primaryDmTarget.sessionId}
                      provider={primaryDmTarget.provider}
                      currentLabel={
                        primaryDmTarget.isOwner
                        && !primaryDmTarget.hasAuthoritativeName
                        && /^星期五\s*[·-]/.test(primaryDmTarget.sessionLabel.trim())
                          ? formatOwnerDisplayName(primaryDmTarget.sessionLabel)
                          : primaryDmTarget.sessionLabel
                      }
                      hasExplicitLabel={primaryDmTarget.hasExplicitLabel}
                      fallbackTitle={primaryDmTarget.sessionId.slice(0, 12)}
                      testIdPrefix="chat-header-session-rename"
                      triggerClassName="px-0.5 py-0 text-[15px] font-semibold text-foreground hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                      inputClassName="h-6 w-36 max-w-[180px] text-xs font-normal"
                      onRenamed={onRefreshMembersAndChannels}
                    />
                  )}
                </h2>
              ) : (
                <h2
                  data-testid="chat-active-channel-title"
                  className="truncate text-[15px] font-semibold leading-tight tracking-tight text-foreground"
                >
                  {channelDisplay.title}
                </h2>
              )}

              {isGroupChannel && typeof groupMemberCount === 'number' && groupMemberCount > 0 && (
                <span
                  data-testid="chat-header-member-count"
                  className="shrink-0 text-[13px] font-normal tabular-nums text-muted-foreground/60"
                >
                  {groupMemberCount}
                </span>
              )}

              {showDmHeaderNodeBadge && (
                <span
                  data-testid="chat-header-node-badge"
                  className="shrink-0 text-[11px] font-normal uppercase tracking-wide text-muted-foreground/65"
                >
                  {dmHeaderNodeBadge}
                </span>
              )}

              {isOwnerOffline && (
                <span
                  data-testid="chat-header-offline-badge"
                  className="shrink-0 rounded-md bg-black/[0.05] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground dark:bg-white/[0.07]"
                >
                  离线只读
                </span>
              )}

              {isArchivedProjectGroup && (
                <span
                  data-testid="chat-header-archived-badge"
                  className="shrink-0 rounded-md bg-black/[0.05] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground dark:bg-white/[0.07]"
                >
                  已结项
                </span>
              )}

              {channelDisplay.badge && (
                <span className="shrink-0 rounded-md bg-black/[0.05] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground dark:bg-white/[0.07]">
                  {channelDisplay.badge}
                </span>
              )}
            </div>

            {showLiveTypingSubtitle && effectiveBusyLabel ? (
              <p
                data-testid="group-chat-typing-indicator"
                role="status"
                aria-live="polite"
                className="mt-0.5 flex items-center gap-1.5 truncate text-[12px] leading-tight text-emerald-600 dark:text-emerald-400"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500"
                />
                <span className="truncate">{effectiveBusyLabel}</span>
              </p>
            ) : (
              <p className="mt-0.5 flex items-center gap-1 truncate text-[12px] leading-tight text-muted-foreground/75">
                {isTransparentAgentDm && <Eye className="h-3 w-3 shrink-0 text-primary/75" />}
                <span className="truncate">{headerSubtitle}</span>
              </p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {connectionStatus !== 'connected' && (
            <div
              data-testid="chat-connection-warning"
              role="status"
              className={`mr-1 inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                connectionStatus === 'disconnected'
                  ? 'bg-destructive/12 text-destructive'
                  : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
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

          {onToggleSearchPanel && (
            <button
              type="button"
              data-testid="chat-header-search-button"
              aria-label="查找聊天记录"
              aria-pressed={searchPanelOpen}
              title="查找聊天记录 (Cmd/Ctrl+F)"
              onClick={onToggleSearchPanel}
              className={`${ICON_BTN_BASE} ${searchPanelOpen ? ICON_BTN_ACTIVE : ICON_BTN_IDLE}`}
            >
              <Search className="h-[17px] w-[17px]" strokeWidth={1.75} />
            </button>
          )}

          {canShowProjectFilesButton && (
            <button
              type="button"
              data-testid="chat-header-files-button"
              aria-label="项目文件与关联目录"
              aria-pressed={isFilesIconActive}
              title="项目文件与关联目录"
              onClick={onToggleFilesSidebar}
              className={`${ICON_BTN_BASE} ${isFilesIconActive ? ICON_BTN_ACTIVE : ICON_BTN_IDLE}`}
            >
              <Folder className="h-[17px] w-[17px]" strokeWidth={1.75} />
            </button>
          )}

          {canShowDmFilesButton && dmPersonalContext && (
            <button
              type="button"
              data-testid="chat-header-files-button"
              aria-label="个人目录"
              aria-pressed={isFilesIconActive}
              disabled={isOwnerOffline}
              title={isOwnerOffline ? '所属节点当前离线，暂不可访问目录' : `个人目录：${dmPersonalContext.workspaceDir}`}
              onClick={() => {
                if (isOwnerOffline) return;
                onToggleRepoDrawer({
                  name: dmPersonalContext.label,
                  path: dmPersonalContext.workspaceDir,
                  ...(dmPersonalContext.isRemote ? { nodeId: dmPersonalContext.nodeId } : {}),
                });
              }}
              className={`${ICON_BTN_BASE} ${isFilesIconActive ? ICON_BTN_ACTIVE : ICON_BTN_IDLE}`}
            >
              <Folder className="h-[17px] w-[17px]" strokeWidth={1.75} />
            </button>
          )}

          {isGroupChannel && (
            <button
              type="button"
              data-testid="group-chat-toggle-members-sidebar"
              aria-label={isMembersIconActive ? '收起群成员' : '展开群成员'}
              aria-pressed={isMembersIconActive}
              title={isMembersIconActive ? '收起群成员' : '展开群成员'}
              onClick={onToggleMembersSidebar}
              className={`${ICON_BTN_BASE} ${isMembersIconActive ? ICON_BTN_ACTIVE : ICON_BTN_IDLE}`}
            >
              <Users className="h-[17px] w-[17px]" strokeWidth={1.75} />
            </button>
          )}

          {hasMoreMenuItems && (
            <div ref={moreMenuRef} className="relative shrink-0">
              <button
                type="button"
                data-testid="chat-header-more-menu-trigger"
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                title="更多操作"
                onClick={() => setMoreMenuOpen((prev) => !prev)}
                className={`${ICON_BTN_BASE} ${moreMenuOpen ? ICON_BTN_ACTIVE : ICON_BTN_IDLE}`}
              >
                <MoreHorizontal className="h-[17px] w-[17px]" strokeWidth={1.75} />
              </button>

              {moreMenuOpen && (
                <div
                  data-testid="chat-header-more-menu"
                  role="menu"
                  aria-label="更多操作"
                  className="absolute right-0 top-full z-40 mt-1.5 w-48 overflow-hidden rounded-xl border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-1.5 shadow-xl"
                >
                  <div className="flex flex-col gap-0.5">
                    {!isGroupChannel && (
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="chat-header-pin-button"
                        aria-pressed={isActiveDmPinned}
                        aria-label={isActiveDmPinned ? '取消置顶单聊' : '置顶单聊'}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onToggleChannelPin(activeChannelId);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                      >
                        {isActiveDmPinned ? (
                          <PixelPinOffIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        ) : (
                          <PixelPinIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate">{isActiveDmPinned ? '取消置顶单聊' : '置顶单聊'}</span>
                      </button>
                    )}

                    {!isGroupChannel && terminalParticipants.length === 1 && (() => {
                      const sole = terminalParticipants[0];
                      const soleAgentId = extractParticipantAgentId(sole);
                      const soleTaskId = sole.taskId?.trim() || soleAgentId || '';
                      if (!soleTaskId) return null;
                      return (
                        <button
                          type="button"
                          role="menuitem"
                          data-testid="chat-header-open-terminal"
                          disabled={isOwnerOffline}
                          title={isOwnerOffline ? '所属节点当前离线，暂不可打开终端' : `打开 ${channelDisplay.title} 终端 CLI`}
                          aria-label={`打开 ${channelDisplay.title} 终端 CLI`}
                          onClick={() => {
                            if (isOwnerOffline) return;
                            setMoreMenuOpen(false);
                            onOpenMessageTerminal({
                              taskId: soleTaskId,
                              nodeId: sole.nodeId || getCurrentSelfPeerId(),
                              agentId: soleAgentId,
                              sessionId: sole.sessionId ?? null,
                              label: sole.sessionLabel || sole.label || channelDisplay.title,
                            });
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-45 dark:hover:bg-white/[0.07]"
                        >
                          <PixelTerminalIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">打开终端</span>
                        </button>
                      );
                    })()}

                    {!isGroupChannel && terminalParticipants.length >= 2 && (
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
                              role="menuitem"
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
                                setMoreMenuOpen(false);
                                onOpenMessageTerminal({
                                  taskId: participantTaskId,
                                  nodeId: participantNodeId,
                                  agentId: participantAgentId,
                                  sessionId: participant.sessionId ?? null,
                                  label: shortLabel,
                                });
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-45 dark:hover:bg-white/[0.07]"
                            >
                              <PixelTerminalIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              <span className="truncate">终端 · {shortLabel}</span>
                            </button>
                          );
                        })}
                      </>
                    )}

                    {!isGroupChannel && dmPersonalContext && (
                      <div
                        data-testid="agent-context-quick-actions"
                        className="mt-0.5 flex flex-col gap-0.5 border-t border-black/[0.06] pt-1 dark:border-white/[0.07]"
                      >
                        <button
                          type="button"
                          role="menuitem"
                          disabled={isOwnerOffline}
                          onClick={() => {
                            if (isOwnerOffline) return;
                            setMoreMenuOpen(false);
                            onToggleRepoDrawer({
                              name: dmPersonalContext.label,
                              path: dmPersonalContext.workspaceDir,
                              ...(dmPersonalContext.isRemote ? { nodeId: dmPersonalContext.nodeId } : {}),
                            });
                          }}
                          title={isOwnerOffline ? '所属节点当前离线，暂不可访问目录' : `打开个人目录：${dmPersonalContext.workspaceDir}`}
                          className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                            isDmPersonalDirActive
                              ? 'bg-primary/12 font-medium text-primary'
                              : 'text-foreground/90 hover:bg-black/[0.05] dark:hover:bg-white/[0.07]'
                          }`}
                        >
                          <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">个人目录</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          disabled={isOwnerOffline}
                          onClick={() => {
                            if (isOwnerOffline) return;
                            setMoreMenuOpen(false);
                            const agentsPath = `${dmPersonalContext.cleanWorkspaceDir}/AGENTS.md`;
                            onOpenTaskFile(agentsPath, dmPersonalContext.nodeId || getCurrentSelfPeerId());
                          }}
                          title={isOwnerOffline ? '所属节点当前离线，暂不可读取远端文档' : `${dmPersonalContext.cleanWorkspaceDir}/AGENTS.md`}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-45 dark:hover:bg-white/[0.07]"
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">AGENTS.md</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          disabled={isOwnerOffline}
                          onClick={() => {
                            if (isOwnerOffline) return;
                            setMoreMenuOpen(false);
                            const memoryPath = `${dmPersonalContext.cleanWorkspaceDir}/memory.md`;
                            onOpenTaskFile(memoryPath, dmPersonalContext.nodeId || getCurrentSelfPeerId());
                          }}
                          title={isOwnerOffline ? '所属节点当前离线，暂不可读取远端文档' : `${dmPersonalContext.cleanWorkspaceDir}/memory.md`}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-45 dark:hover:bg-white/[0.07]"
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">memory</span>
                        </button>
                      </div>
                    )}

                    {canShowProjectFilesButton && onToggleFilesSidebar && (
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="chat-header-more-open-files"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onToggleFilesSidebar();
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                      >
                        <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">项目文件与关联目录</span>
                      </button>
                    )}

                    {canEditChannelAvatar && (
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="chat-header-more-change-avatar"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onOpenProjectAvatarPicker();
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                      >
                        <Sparkles className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">{isProjectGroup ? '更换项目群头像' : '更换群头像'}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      {isAutoWakePaused && (
        <div
          data-testid="chat-auto-wake-paused-banner"
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-500/10 px-5 py-2 text-xs text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="min-w-0">
              {activeChannel.autoWakePauseReason?.trim()
                || '已达自动协作上限（10 分钟超过 30 轮），已暂停自动唤醒'}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {resumeAutoWakeError && (
              <span
                data-testid="chat-resume-auto-wakeup-error"
                className="text-[11px] text-destructive"
              >
                {resumeAutoWakeError}
              </span>
            )}
            {onResumeAutoWakeup && (
              <button
                type="button"
                data-testid="chat-resume-auto-wakeup-button"
                disabled={isResumingAutoWake}
                onClick={() => void handleResumeAutoWakeup()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-600/15 px-2.5 py-1 text-[11px] font-medium text-amber-900 transition-colors hover:bg-amber-600/25 disabled:cursor-not-allowed disabled:opacity-55 dark:bg-amber-400/15 dark:text-amber-100 dark:hover:bg-amber-400/25"
              >
                <Play className="h-3 w-3 shrink-0" />
                <span>{isResumingAutoWake ? '恢复中…' : '恢复自动唤醒'}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

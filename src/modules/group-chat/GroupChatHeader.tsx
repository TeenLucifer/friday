import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Eye, FileText, Folder, MoreHorizontal, PanelLeft, Play, Search, WifiOff } from 'lucide-react';

import type { AgentAvatarIndex } from '@/modules/group-chat/agentAvatarIndex';
import {
  formatOwnerDisplayName,
  type ChannelDisplayInfo,
} from '@/modules/group-chat/channelDisplay';
import { GroupChannelAvatar } from '@/modules/group-chat/GroupChatAvatar';
import type { OpenMessageTerminalTarget } from '@/modules/group-chat/GroupChatMessageCard';
import {
  buildOfflineRemoteNodeIdSet,
  isRemoteNodeOffline,
  resolveNodeMachineBadge,
} from '@/modules/group-chat/structuredMentions';
import {
  SessionInlineRenameControl,
  TaskContextQuickActions,
  type TaskContextDirectoryTarget,
} from '@/modules/tasks';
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
  PixelChevronsLeftIcon,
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
  onToggleChannelPin: (channelId: string) => void;
  onOpenMessageTerminal: (target: OpenMessageTerminalTarget & { agentId?: string | null }) => void;
  onResumeAutoWakeup?: (channelId: string) => Promise<unknown>;
  onOpenProjectFilesRoot?: (target: TaskContextDirectoryTarget) => void;
  activeProjectFilesPath?: string | null;
  searchPanelOpen?: boolean;
  onToggleSearchPanel?: () => void;
};

/** Top channel bar for GroupChatPanel: avatar/title, project/DM quick actions, pin/members/terminal controls, and socket warning. */
export function GroupChatHeader({
  activeChannel,
  activeChannelId,
  channelDisplay,
  headerSubtitle,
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
  mobileChannelsOpen,
  connectionStatus,
  projectGroupTarget,
  primaryDmTarget,
  dmPersonalContext,
  isDmPersonalDirActive,
  onToggleMobileChannels,
  onOpenProjectAvatarPicker,
  onRefreshMembersAndChannels,
  onToggleRepoDrawer,
  onOpenTaskFile,
  onToggleMembersSidebar,
  onToggleChannelPin,
  onOpenMessageTerminal,
  onResumeAutoWakeup,
  onOpenProjectFilesRoot,
  activeProjectFilesPath = null,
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
  // Controls the compact "More" popover in DM headers that folds lower-frequency personal workspace actions.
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

  return (
    <div className="shrink-0">
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background/95 px-4">
      <div className="flex min-w-0 shrink items-center gap-2.5">
        <button
          type="button"
          data-testid="mobile-chat-channels-toggle"
          aria-label="切换会话"
          aria-expanded={mobileChannelsOpen}
          title="切换会话"
          onClick={onToggleMobileChannels}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors md:hidden ${
            mobileChannelsOpen
              ? 'bg-primary/10 text-primary hover:bg-primary/15'
              : 'text-muted-foreground hover:bg-accent hover:text-foreground'
          }`}
        >
          <PanelLeft className="h-4 w-4" />
        </button>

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
            className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md p-0.5 transition-transform hover:scale-105 hover:bg-accent/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-65 disabled:hover:scale-100 disabled:hover:bg-transparent"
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
                className="flex min-w-0 items-center text-[13px] font-semibold text-foreground"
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
                    className="truncate px-0.5 py-0 text-[13px] font-semibold text-foreground/85"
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
                    triggerClassName="px-0.5 py-0 text-[13px] font-semibold text-foreground hover:bg-accent/70"
                    inputClassName="h-5 w-36 max-w-[180px] text-xs font-normal"
                    onRenamed={onRefreshMembersAndChannels}
                  />
                )}
              </h2>
            ) : (
              <h2
                data-testid="chat-active-channel-title"
                className="truncate text-[13px] font-semibold text-foreground"
              >
                {channelDisplay.title}
              </h2>
            )}
            {showDmHeaderNodeBadge && (
              <span
                data-testid="chat-header-node-badge"
                className="font-pixel shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[8px] font-medium leading-none text-muted-foreground"
              >
                {dmHeaderNodeBadge}
              </span>
            )}
            {isOwnerOffline && (
              <span
                data-testid="chat-header-offline-badge"
                className="shrink-0 rounded-[2px] border border-border/80 bg-muted/85 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
              >
                离线只读
              </span>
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
            onOpenDirectoryTarget={onOpenProjectFilesRoot}
            activeDirectoryPath={activeProjectFilesPath}
            className="hidden min-w-0 justify-end sm:flex"
          />
        )}

        {!isGroupChannel && dmPersonalContext && (
          <div ref={moreMenuRef} className="relative shrink-0">
            <button
              type="button"
              data-testid="chat-header-more-menu-trigger"
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              title={isOwnerOffline ? '更多操作（所属节点离线）' : '个人目录与文档（AGENTS.md / memory）'}
              onClick={() => setMoreMenuOpen((prev) => !prev)}
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors ${
                moreMenuOpen || isDmPersonalDirActive
                  ? 'border-primary/45 bg-primary/10 text-primary'
                  : 'border-border/65 bg-card/80 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground'
              }`}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>

            {moreMenuOpen && (
              <div
                data-testid="chat-header-more-menu"
                role="menu"
                aria-label="个人目录与文档"
                className="absolute right-0 top-full z-40 mt-1.5 w-44 overflow-hidden rounded-lg border border-border/80 bg-popover/95 p-1 shadow-lg backdrop-blur-md"
              >
                <div data-testid="agent-context-quick-actions" className="flex flex-col gap-0.5">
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
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                      isDmPersonalDirActive
                        ? 'bg-primary/15 font-medium text-primary'
                        : 'text-foreground/90 hover:bg-accent'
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
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-45"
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
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground/90 transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">memory</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="flex shrink-0 items-center gap-1.5">
          {onToggleSearchPanel && (
            <button
              type="button"
              data-testid="chat-header-search-button"
              aria-label="查找聊天记录"
              aria-pressed={searchPanelOpen}
              title="查找聊天记录 (Cmd/Ctrl+F)"
              onClick={onToggleSearchPanel}
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors ${
                searchPanelOpen
                  ? 'border-primary/50 bg-primary/15 text-primary'
                  : 'border-border/65 bg-card/80 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground'
              }`}
            >
              <Search className="h-3.5 w-3.5" />
            </button>
          )}

          {isGroupChannel && !membersSidebarOpen && (
            <button
              type="button"
              data-testid="group-chat-toggle-members-sidebar"
              aria-label="展开群成员"
              title="展开群成员"
              onClick={onToggleMembersSidebar}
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
              onClick={() => onToggleChannelPin(activeChannelId)}
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors ${
                isActiveDmPinned
                  ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                  : 'border-border/65 bg-card/80 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground'
              }`}
            >
              {isActiveDmPinned ? <PixelPinOffIcon className="h-3.5 w-3.5" /> : <PixelPinIcon className="h-3.5 w-3.5" />}
            </button>
          )}

          {!isGroupChannel && agentParticipants.length === 1 && (() => {
            const sole = agentParticipants[0];
            const soleAgentId = extractParticipantAgentId(sole);
            const soleTaskId = sole.taskId?.trim() || soleAgentId || '';
            if (!soleTaskId) return null;
            return (
              <button
                type="button"
                data-testid="chat-header-open-terminal"
                disabled={isOwnerOffline}
                title={isOwnerOffline ? '所属节点当前离线，暂不可打开终端' : `打开 ${channelDisplay.title} 终端 CLI`}
                aria-label={`打开 ${channelDisplay.title} 终端 CLI`}
                onClick={() => {
                  if (isOwnerOffline) return;
                  onOpenMessageTerminal({
                    taskId: soleTaskId,
                    nodeId: sole.nodeId || getCurrentSelfPeerId(),
                    agentId: soleAgentId,
                    sessionId: sole.sessionId ?? null,
                    label: sole.sessionLabel || sole.label || channelDisplay.title,
                  });
                }}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/65 bg-card/80 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
              >
                <PixelTerminalIcon className="h-3.5 w-3.5 shrink-0" />
                <span>终端</span>
              </button>
            );
          })()}

          {!isGroupChannel && agentParticipants.length >= 2 && (
            <div className="flex shrink-0 items-center gap-1">
              {agentParticipants
                .filter((participant) => Boolean(participant.taskId || extractParticipantAgentId(participant)))
                .map((participant) => {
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
                      className="inline-flex h-7 max-w-[132px] shrink-0 items-center gap-1 rounded-md border border-border/65 bg-card/80 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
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
      {isAutoWakePaused && (
        <div
          data-testid="chat-auto-wake-paused-banner"
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/35 bg-amber-500/10 px-4 py-2 text-xs text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-200"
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
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-600/40 bg-background/90 px-2.5 py-1 text-[11px] font-medium text-amber-900 shadow-sm transition-colors hover:border-amber-600/70 hover:bg-amber-500/15 disabled:cursor-not-allowed disabled:opacity-55 dark:border-amber-400/40 dark:text-amber-100"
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

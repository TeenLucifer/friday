import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronRight,
  MoreHorizontal,
  Play,
  WifiOff,
} from 'lucide-react';

import type { AgentAvatarIndex } from '@/modules/group-chat/agentAvatarIndex';
import {
  formatOwnerDisplayName,
  type ChannelDisplayInfo,
} from '@/modules/group-chat/channelDisplay';
import { GroupChannelAvatar } from '@/modules/group-chat/GroupChatAvatar';
import type { GroupChatRightSidebarTab } from '@/modules/group-chat/GroupChatMembersSidebar';
import type { OpenMessageTerminalTarget } from '@/modules/group-chat/GroupChatMessageCard';
import { resolveNodeMachineBadge } from '@/modules/group-chat/structuredMentions';
import { SessionInlineRenameControl } from '@/modules/tasks';
import { COORDINATOR_TASK_ID, isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelParticipant,
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  LLMProvider,
} from '@/shared/types';
import { PixelBusyMatrix } from '@/shared/ui';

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

export type GroupChatHeaderProps = {
  activeChannel: GroupChannelSummary;
  activeChannelId: string;
  channelDisplay: ChannelDisplayInfo;
  headerSubtitle: string;
  /** Optional subtle member count displayed beside group channel titles. */
  groupMemberCount?: number | null;
  members: readonly GroupMemberRecord[];
  nodes?: readonly GroupMemberNodeStatus[];
  agentAvatarIndex: AgentAvatarIndex;
  busyChannelByMember: ReadonlyMap<string, string>;
  agentParticipants?: readonly GroupChannelParticipant[];
  isProjectGroup: boolean;
  isArchivedProjectGroup: boolean;
  isOwnerOffline?: boolean;
  isGroupChannel: boolean;
  isTransparentAgentDm: boolean;
  isActiveDmPinned?: boolean;
  membersSidebarOpen: boolean;
  rightSidebarTab?: GroupChatRightSidebarTab;
  mobileChannelsOpen?: boolean;
  connectionStatus: 'connecting' | 'connected' | 'disconnected';
  projectGroupTarget?: { taskId: string; nodeId: string } | null;
  primaryDmTarget: PrimaryDmTargetInfo | null;
  dmPersonalContext?: DmPersonalContextInfo | null;
  isDmPersonalDirActive?: boolean;
  onToggleMobileChannels?: () => void;
  onOpenProjectAvatarPicker: () => void;
  onOpenDmAgentQuickCard?: () => void;
  onRefreshMembersAndChannels: () => void;
  onToggleRepoDrawer?: (target: { name: string; path: string; nodeId?: string }) => void;
  onOpenTaskFile?: (filePath: string, nodeId: string) => void;
  onToggleMembersSidebar: () => void;
  onToggleFilesSidebar?: () => void;
  onToggleChannelPin?: (channelId: string) => void;
  onOpenMessageTerminal?: (target: OpenMessageTerminalTarget & { agentId?: string | null }) => void;
  onResumeAutoWakeup?: (channelId: string) => Promise<unknown>;
  searchPanelOpen?: boolean;
  onToggleSearchPanel?: () => void;
};

const ICON_BTN_BASE =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center transition-colors [clip-path:var(--gba-cut-sm)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-45';
const ICON_BTN_IDLE =
  'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground';
const ICON_BTN_ACTIVE =
  'bg-[var(--gba-cta)] text-primary dark:text-[var(--gba-blue)]';

/** Ultra-minimal modern IM top channel bar: avatar/title + concise subtitle on the left, single `⋯` toggle for the unified right sidebar on the right. */
export function GroupChatHeader({
  activeChannel,
  activeChannelId,
  channelDisplay,
  headerSubtitle,
  groupMemberCount = null,
  members,
  nodes = [],
  agentAvatarIndex,
  busyChannelByMember,
  isProjectGroup,
  isArchivedProjectGroup,
  isOwnerOffline = false,
  isGroupChannel,
  membersSidebarOpen,
  connectionStatus,
  primaryDmTarget,
  onOpenProjectAvatarPicker,
  onOpenDmAgentQuickCard,
  onRefreshMembersAndChannels,
  onToggleMembersSidebar,
  onResumeAutoWakeup,
}: GroupChatHeaderProps) {
  const dmPeer = !isGroupChannel ? (channelDisplay.focusAgent ?? channelDisplay.primaryAgent) : null;
  const dmPeerNodeId = dmPeer ? normalizePeerId(dmPeer.nodeId) : null;
  const dmPeerIsOwner = Boolean(dmPeer && (dmPeer.kind === 'owner' || dmPeer.taskId === COORDINATOR_TASK_ID));
  const canOpenDmQuickCard = Boolean(!isGroupChannel && dmPeer && onOpenDmAgentQuickCard);
  const isAvatarEditLocked = isProjectGroup && (isOwnerOffline || isArchivedProjectGroup);
  const [isResumingAutoWake, setIsResumingAutoWake] = useState(false);
  const [resumeAutoWakeError, setResumeAutoWakeError] = useState<string | null>(null);

  useEffect(() => {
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
                    ? '节点离线'
                    : '已归档'
                  : '更换头像'
              }
              aria-label={isProjectGroup ? '更换项目群头像' : '更换群头像'}
              onClick={() => {
                if (isAvatarEditLocked) return;
                onOpenProjectAvatarPicker();
              }}
              className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-lg p-0.5 transition-transform hover:scale-105 hover:bg-[var(--surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-65 disabled:hover:scale-100 disabled:hover:bg-transparent"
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
          ) : canOpenDmQuickCard ? (
            <button
              type="button"
              data-testid="chat-header-dm-avatar-trigger"
              title="查看成员信息"
              aria-label={`查看 ${channelDisplay.title} 成员信息`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onOpenDmAgentQuickCard}
              className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-lg p-0.5 transition-transform hover:scale-105 hover:bg-[var(--surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <GroupChannelAvatar
                channel={activeChannel}
                members={members}
                agentAvatarIndex={agentAvatarIndex}
                busyChannelByMember={busyChannelByMember}
                size="sm"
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
                <>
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
                        triggerClassName="px-0.5 py-0 text-[15px] font-semibold text-foreground hover:bg-[var(--surface-hover)]"
                        inputClassName="h-6 w-36 max-w-[180px] text-xs font-normal"
                        onRenamed={onRefreshMembersAndChannels}
                      />
                    )}
                  </h2>
                  {canOpenDmQuickCard && (
                    <button
                      type="button"
                      data-testid="chat-header-dm-agent-trigger"
                      aria-label={`查看 ${channelDisplay.title} 成员信息`}
                      title="查看成员信息"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={onOpenDmAgentQuickCard}
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/75 transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  )}
                </>
              ) : canOpenDmQuickCard ? (
                <button
                  type="button"
                  data-testid="chat-header-dm-agent-trigger"
                  aria-label={`查看 ${channelDisplay.title} 成员信息`}
                  title="查看成员信息"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={onOpenDmAgentQuickCard}
                  className="inline-flex min-w-0 items-center gap-1 rounded px-0.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  <h2
                    data-testid="chat-active-channel-title"
                    className="truncate text-[15px] font-semibold leading-tight tracking-tight text-foreground"
                  >
                    {channelDisplay.title}
                  </h2>
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/75" />
                </button>
              ) : (
                <h2
                  data-testid="chat-active-channel-title"
                  className="truncate text-[15px] font-semibold leading-tight tracking-tight text-foreground"
                >
                  {channelDisplay.title}
                </h2>
              )}

              {isGroupChannel && !isProjectGroup && typeof groupMemberCount === 'number' && groupMemberCount > 0 && (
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
                  className="shrink-0 bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground [clip-path:var(--gba-cut-sm)]"
                >
                  离线只读
                </span>
              )}

              {isArchivedProjectGroup && (
                <span
                  data-testid="chat-header-archived-badge"
                  className="shrink-0 bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground [clip-path:var(--gba-cut-sm)]"
                >
                  已结项
                </span>
              )}

              {channelDisplay.badge && (
                <span className="shrink-0 bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground [clip-path:var(--gba-cut-sm)]">
                  {channelDisplay.badge}
                </span>
              )}
            </div>

            <p className="mt-0.5 flex items-center gap-1 truncate text-[12px] leading-tight text-muted-foreground/75">
              <span className="truncate">{headerSubtitle}</span>
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {connectionStatus !== 'connected' && (
            <div
              data-testid="chat-connection-warning"
              role="status"
              className={`mr-1 inline-flex shrink-0 items-center gap-1 px-2.5 py-0.5 text-[11px] font-medium [clip-path:var(--gba-cut-sm)] ${
                connectionStatus === 'disconnected'
                  ? 'bg-destructive/15 text-destructive'
                  : 'bg-[#FFF4D8] text-[var(--gba-gold-text,#975800)] dark:bg-[#FFD16A]/15'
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

          <button
            type="button"
            data-testid="chat-header-more-menu-trigger"
            aria-label={membersSidebarOpen ? '收起右侧栏' : '展开右侧栏'}
            aria-pressed={membersSidebarOpen}
            title={membersSidebarOpen ? '收起右侧栏' : '展开右侧栏'}
            onClick={onToggleMembersSidebar}
            className={`${ICON_BTN_BASE} ${membersSidebarOpen ? ICON_BTN_ACTIVE : ICON_BTN_IDLE}`}
          >
            <MoreHorizontal className="h-[18px] w-[18px]" strokeWidth={1.75} />
          </button>
        </div>
      </header>

      {isAutoWakePaused && (
        <div
          data-testid="chat-auto-wake-paused-banner"
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E6CFA0] bg-[#FFF4D8] px-5 py-2 text-xs text-[var(--gba-gold-text,#975800)] dark:border-[#FFD16A]/25 dark:bg-[#FFD16A]/10"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--gba-gold-text,#975800)]" />
            <span className="min-w-0">
              {activeChannel.autoWakePauseReason?.trim()
                || '自动协作达上限，已暂停自动唤醒'}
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
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[#E6CFA0] bg-white/80 px-2.5 py-1 text-[11px] font-medium text-[var(--gba-gold-text,#975800)] transition-colors hover:bg-white disabled:cursor-not-allowed disabled:opacity-55 dark:border-[#FFD16A]/30 dark:bg-[#FFD16A]/15 dark:hover:bg-[#FFD16A]/25"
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

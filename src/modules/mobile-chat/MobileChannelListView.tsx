import { memo, useLayoutEffect, useMemo, useRef } from 'react';
import { ChevronRight, Plus, Search } from 'lucide-react';

import {
  formatStructuredMentionPreview,
  GROUP_MAIN_CHANNEL_ID,
  GroupChannelAvatar,
  isAgentToAgentDmChannel,
  isArchivedAgentTarget,
  isArchivedProjectChannel,
  isChannelHidden,
  isProjectGroupChannel,
  resolveBusyChannelByMember,
  resolveChannelDisplay,
  stripMarkdownForPreview,
  useGroupChat,
  useGroupChatDraftsOptional,
  useHiddenChannels,
  usePinnedDmChannels,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { normalizePeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary } from '@/shared/types';
import { PixelPokeBallBrandMark } from '@/shared/ui';

export type MobileChannelListViewProps = {
  /** Kept mounted when navigating to secondary views so DOM scroll position is preserved seamlessly. */
  visible: boolean;
  listScrollTopRef: React.MutableRefObject<number>;
  onSelectChannel: (channelId: string) => void;
  onOpenSearch: () => void;
  onOpenNewDm: () => void;
  onOpenObserverList: () => void;
};

function formatMobileChannelTitle(title: string, isProjectGroup: boolean): string {
  if (!isProjectGroup) return title;
  const stripped = title.replace(/\s*[·•]\s*项目群\s*$/, '').trim();
  return stripped || title;
}

function formatMobileShortTime(iso?: string | null): string {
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
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear()
    && date.getMonth() === yesterday.getMonth()
    && date.getDate() === yesterday.getDate();
  if (isYesterday) return '昨天';
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function getChannelSortTimestamp(channel: GroupChannelSummary): number {
  const raw = channel.lastMessageAt || channel.updatedAt || channel.createdAt;
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function isEmptyUnreadDm(channel: GroupChannelSummary): boolean {
  if (channel.id === GROUP_MAIN_CHANNEL_ID || isProjectGroupChannel(channel)) {
    return false;
  }
  return !channel.lastMessageAt?.trim() && !channel.lastMessagePreview?.trim() && (channel.unreadCount ?? 0) === 0;
}

/** Screen 1 of FRIDAY v3.4.0 Mobile Web / PWA: minimalist flat chronological IM channel list (aligned to V3 mockup). */
export const MobileChannelListView = memo(function MobileChannelListView({
  visible,
  listScrollTopRef,
  onSelectChannel,
  onOpenSearch,
  onOpenNewDm,
  onOpenObserverList,
}: MobileChannelListViewProps) {
  const {
    channels,
    members,
    memberNodes,
    agentAvatarIndex,
    messagesByChannel,
    connectionStatus,
    isLoadingChannels,
  } = useGroupChat();
  const draftsContext = useGroupChatDraftsOptional();
  const { nodes: workbenchNodes, selfPeerId } = useNodes();
  const { hiddenMap } = useHiddenChannels();
  const { isPinned } = usePinnedDmChannels();

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // Restore saved scrollTop whenever returning to Screen 1 from chat / info / search.
  useLayoutEffect(() => {
    if (!visible) return;
    const el = scrollContainerRef.current;
    if (el && listScrollTopRef.current > 0) {
      el.scrollTop = listScrollTopRef.current;
    }
  }, [listScrollTopRef, visible]);

  const busyChannelByMember = useMemo(
    () => resolveBusyChannelByMember(channels, members, messagesByChannel),
    [channels, members, messagesByChannel],
  );

  const busyChannelIds = useMemo(() => {
    const set = new Set<string>();
    for (const channelId of busyChannelByMember.values()) {
      if (channelId) set.add(channelId);
    }
    return set;
  }, [busyChannelByMember]);

  const { flatChannels, observerChannels } = useMemo(() => {
    const mainList: GroupChannelSummary[] = [];
    const observers: GroupChannelSummary[] = [];

    for (const channel of channels) {
      if (channel.deletedAt) continue;
      if (channel.hidden || isChannelHidden(channel, hiddenMap)) continue;
      if (isAgentToAgentDmChannel(channel)) {
        observers.push(channel);
        continue;
      }
      if (isArchivedProjectChannel(channel)) continue;
      if (isEmptyUnreadDm(channel)) continue;
      // Hide 1v1 DMs belonging strictly to archived employees.
      if (channel.id !== GROUP_MAIN_CHANNEL_ID && !isProjectGroupChannel(channel)) {
        const display = resolveChannelDisplay(channel, agentAvatarIndex);
        const focus = display.focusAgent;
        if (
          focus
          && isArchivedAgentTarget(
            {
              nodeId: normalizePeerId(focus.nodeId, selfPeerId),
              agentId: (focus as typeof focus & { agentId?: string | null }).agentId,
              taskId: focus.taskId,
              sessionId: focus.sessionId,
            },
            agentAvatarIndex,
          )
        ) {
          continue;
        }
      }
      mainList.push(channel);
    }

    mainList.sort((a, b) => {
      const aMain = a.id === GROUP_MAIN_CHANNEL_ID ? 1 : 0;
      const bMain = b.id === GROUP_MAIN_CHANNEL_ID ? 1 : 0;
      if (aMain !== bMain) return bMain - aMain;

      const aPinned = isPinned(a.id) ? 1 : 0;
      const bPinned = isPinned(b.id) ? 1 : 0;
      if (aPinned !== bPinned) return bPinned - aPinned;

      return getChannelSortTimestamp(b) - getChannelSortTimestamp(a);
    });

    observers.sort((a, b) => getChannelSortTimestamp(b) - getChannelSortTimestamp(a));
    return { flatChannels: mainList, observerChannels: observers };
  }, [agentAvatarIndex, channels, hiddenMap, isPinned, selfPeerId]);

  const effectiveNodes = useMemo(
    () =>
      memberNodes.length > 0
        ? memberNodes
        : workbenchNodes.map((n) => ({
            nodeId: n.id,
            nodeName: n.displayName,
            platform: n.platform,
            reachable: n.isLocal || n.status === 'online',
            isLocal: Boolean(n.isLocal),
          })),
    [memberNodes, workbenchNodes],
  );

  const isReconnecting = connectionStatus === 'connecting' || connectionStatus === 'disconnected';
  const draftsByChannel = draftsContext?.draftsByChannel;

  return (
    <div
      data-testid="mobile-channel-list-view"
      aria-hidden={!visible}
      className={`${visible ? 'flex' : 'hidden'} h-full w-full flex-col bg-[var(--surface-chat)] text-foreground`}
    >
      {/* Single minimalist top bar (48px + safe-area-inset-top) — zero borders, zero online green dot */}
      <header
        data-testid="mobile-list-header"
        className="shrink-0 bg-[color-mix(in_srgb,var(--surface-chat)_95%,transparent)] backdrop-blur-md"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        <div className="flex h-12 items-center justify-between px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <PixelPokeBallBrandMark variant="color" className="h-6 w-6 shrink-0" />
            <h1
              data-testid="mobile-list-brand-title"
              className={`truncate text-[18px] font-bold tracking-tight ${
                isReconnecting ? 'text-muted-foreground' : 'text-foreground'
              }`}
            >
              {isReconnecting ? '连接中…' : 'FRIDAY'}
            </h1>
          </div>

          <button
            type="button"
            data-testid="mobile-list-new-dm-btn"
            aria-label="发起私聊"
            onClick={onOpenNewDm}
            className="-mr-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-foreground/85 transition-colors active:bg-black/[0.06] dark:active:bg-white/[0.08]"
          >
            <Plus className="h-[22px] w-[22px]" strokeWidth={2} />
          </button>
        </div>

        {/* Soft rounded borderless search capsule */}
        <div className="px-4 pb-2.5 pt-0.5">
          <button
            type="button"
            data-testid="mobile-list-search-trigger"
            onClick={onOpenSearch}
            className="flex h-9 w-full items-center justify-center gap-1.5 bg-[var(--surface-card)] px-3 text-[14px] text-muted-foreground shadow-[inset_0_0_0_1px_var(--surface-hairline)] transition-colors [clip-path:var(--gba-cut)] active:bg-[var(--surface-hover)] dark:shadow-none dark:active:bg-[var(--surface-hover)]"
          >
            <Search className="h-4 w-4 shrink-0 opacity-75" />
            <span>搜索</span>
          </button>
        </div>
      </header>

      {/* Flat chronological channel stream — zero section headers, zero node badges, zero bottom Tab bar */}
      <div
        ref={scrollContainerRef}
        data-testid="mobile-channel-list-scroll"
        onScroll={(event) => {
          listScrollTopRef.current = event.currentTarget.scrollTop;
        }}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden"
        style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}
      >
        {isLoadingChannels && flatChannels.length === 0 ? (
          <div className="flex h-40 items-center justify-center text-sm text-muted-foreground">
            加载中…
          </div>
        ) : flatChannels.length === 0 ? (
          <div className="flex h-44 flex-col items-center justify-center gap-2 px-6 text-center text-sm text-muted-foreground">
            <span>暂无会话</span>
          </div>
        ) : (
          <ul data-testid="mobile-channel-list-items" className="w-full">
            {flatChannels.map((channel) => {
              const isProjectGroup = isProjectGroupChannel(channel);
              const isGroup = channel.id === GROUP_MAIN_CHANNEL_ID || isProjectGroup || channel.kind === 'group';
              const display = resolveChannelDisplay(channel, agentAvatarIndex);
              const title = formatMobileChannelTitle(display.title, isProjectGroup);
              const timeText = formatMobileShortTime(channel.lastMessageAt || channel.updatedAt);
              const unreadCount = Math.max(0, channel.unreadCount ?? 0);
              const pinned = channel.id === GROUP_MAIN_CHANNEL_ID || isPinned(channel.id);
              const isBusy = busyChannelIds.has(channel.id);

              const draftText = draftsByChannel?.[channel.id]?.text?.trim() || '';
              const rawPreview = channel.lastMessagePreview?.trim() || '';
              const cleanedPreview = rawPreview
                ? stripMarkdownForPreview(
                    formatStructuredMentionPreview(rawPreview, {
                      members,
                      participants: channel.participants,
                      agentAvatarIndex,
                      nodes: effectiveNodes,
                    }),
                  )
                : '';
              const senderPrefix =
                isGroup && channel.lastSenderName?.trim() && cleanedPreview
                  ? `${channel.lastSenderName.trim()}: `
                  : '';

              return (
                <li key={channel.id}>
                  <button
                    type="button"
                    data-testid={`mobile-channel-row-${channel.id}`}
                    data-pinned={pinned ? 'true' : 'false'}
                    onClick={() => onSelectChannel(channel.id)}
                    className={`flex min-h-[70px] w-full items-stretch pl-4 text-left transition-colors active:bg-[var(--surface-hover)] ${
                      pinned ? 'bg-[var(--surface-pinned)]' : ''
                    }`}
                  >
                    {/* Left 46px avatar + subtle breathing green dot when channel is busy */}
                    <div className="relative my-auto flex h-[46px] w-[46px] shrink-0 items-center justify-center">
                      {channel.id === GROUP_MAIN_CHANNEL_ID ? (
                        <div className="flex h-[46px] w-[46px] items-center justify-center bg-[var(--surface-card)] shadow-[inset_0_0_0_1px_var(--surface-hairline)] [clip-path:var(--gba-cut)] dark:shadow-none">
                          <PixelPokeBallBrandMark variant="color" className="h-8 w-8" />
                        </div>
                      ) : (
                        <div className="flex h-[46px] w-[46px] items-center justify-center overflow-hidden bg-[var(--surface-card)] shadow-[inset_0_0_0_1px_var(--surface-hairline)] [clip-path:var(--gba-cut)] dark:shadow-none">
                          <div className="scale-[1.22]">
                            <GroupChannelAvatar
                              channel={channel}
                              members={members}
                              agentAvatarIndex={agentAvatarIndex}
                              size="xl"
                            />
                          </div>
                        </div>
                      )}
                      {isBusy && (
                        <span
                          data-testid={`mobile-channel-busy-dot-${channel.id}`}
                          aria-label="处理中"
                          className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 animate-pulse rounded-full bg-[var(--gba-green)] ring-2 ring-[var(--surface-chat)]"
                        />
                      )}
                    </div>

                    {/* Right text block with WeChat/iOS inset-left thin divider */}
                    <div className="ml-3 flex min-w-0 flex-1 flex-col justify-center border-b border-[var(--surface-divider)] py-3 pr-4">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-[16px] font-medium leading-snug text-foreground">
                          {title}
                        </span>
                        {timeText && (
                          <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">
                            {timeText}
                          </span>
                        )}
                      </div>

                      <div className="mt-1 flex items-center justify-between gap-2">
                        <p className="min-w-0 flex-1 truncate text-[13px] leading-snug text-muted-foreground">
                          {draftText ? (
                            <>
                              <span className="mr-1 font-medium text-destructive">[草稿]</span>
                              <span>{draftText}</span>
                            </>
                          ) : cleanedPreview ? (
                            <span>
                              {senderPrefix}
                              {cleanedPreview}
                            </span>
                          ) : (
                            <span className="opacity-60">暂无消息</span>
                          )}
                        </p>

                        {unreadCount > 0 && (
                          <span
                            data-testid={`mobile-channel-unread-${channel.id}`}
                            className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-destructive px-1.5 text-[11px] font-semibold tabular-nums leading-none text-white"
                          >
                            {unreadCount > 99 ? '99+' : unreadCount}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {/* Quiet single-line observer entry at the very bottom */}
        {observerChannels.length > 0 && (
          <div className="px-4 py-3">
            <button
              type="button"
              data-testid="mobile-observer-entry"
              onClick={onOpenObserverList}
              className="flex w-full items-center justify-center gap-1 py-2 text-[13px] text-muted-foreground/75 transition-colors active:text-foreground"
            >
              <span>员工协作 · {observerChannels.length}</span>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-75" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
});

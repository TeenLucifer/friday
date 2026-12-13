import { memo, useMemo } from 'react';
import { ChevronLeft } from 'lucide-react';

import {
  formatStructuredMentionPreview,
  GroupChannelAvatar,
  isAgentToAgentDmChannel,
  isChannelHidden,
  resolveChannelDisplay,
  stripMarkdownForPreview,
  useGroupChat,
  useHiddenChannels,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import type { GroupChannelSummary } from '@/shared/types';

export type MobileObserverListViewProps = {
  onBack: () => void;
  onSelectChannel: (channelId: string) => void;
};

function formatShortTime(iso?: string | null): string {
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
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function getSortTs(ch: GroupChannelSummary): number {
  const raw = ch.lastMessageAt || ch.updatedAt || ch.createdAt;
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Secondary drill-down view listing agent-to-agent oversight DM channels (`员工协作（旁观）`). */
export const MobileObserverListView = memo(function MobileObserverListView({
  onBack,
  onSelectChannel,
}: MobileObserverListViewProps) {
  const { channels, members, memberNodes, agentAvatarIndex } = useGroupChat();
  const { nodes: workbenchNodes } = useNodes();
  const { hiddenMap } = useHiddenChannels();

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

  const observerChannels = useMemo(() => {
    return channels
      .filter((ch) => !ch.deletedAt && !ch.hidden && !isChannelHidden(ch, hiddenMap) && isAgentToAgentDmChannel(ch))
      .sort((a, b) => getSortTs(b) - getSortTs(a));
  }, [channels, hiddenMap]);

  return (
    <div
      data-testid="mobile-observer-list-view"
      className="flex h-full w-full flex-col bg-[var(--surface-chat)] text-foreground"
    >
      <header
        className="shrink-0 bg-[color-mix(in_srgb,var(--surface-chat)_95%,transparent)] backdrop-blur-md"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        <div className="flex h-12 items-center justify-between px-2">
          <button
            type="button"
            data-testid="mobile-observer-back-btn"
            aria-label="返回"
            onClick={onBack}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-foreground/85 transition-colors active:bg-black/[0.06] dark:active:bg-white/[0.08]"
          >
            <ChevronLeft className="h-6 w-6" />
          </button>
          <h1 className="truncate text-[16px] font-semibold text-foreground">
            员工协作（旁观）
          </h1>
          <span aria-hidden="true" className="h-11 w-11 shrink-0" />
        </div>
      </header>

      <div
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden"
        style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}
      >
        {observerChannels.length === 0 ? (
          <div className="flex h-40 items-center justify-center text-sm text-muted-foreground">
            暂无协作记录
          </div>
        ) : (
          <ul>
            {observerChannels.map((channel) => {
              const display = resolveChannelDisplay(channel, agentAvatarIndex);
              const timeText = formatShortTime(channel.lastMessageAt || channel.updatedAt);
              const preview = channel.lastMessagePreview?.trim()
                ? stripMarkdownForPreview(
                    formatStructuredMentionPreview(channel.lastMessagePreview.trim(), {
                      members,
                      participants: channel.participants,
                      agentAvatarIndex,
                      nodes: effectiveNodes,
                    }),
                  )
                : '暂无消息';
              return (
                <li key={channel.id}>
                  <button
                    type="button"
                    data-testid={`mobile-observer-row-${channel.id}`}
                    onClick={() => onSelectChannel(channel.id)}
                    className="flex min-h-[70px] w-full items-stretch pl-4 text-left transition-colors active:bg-black/[0.04] dark:active:bg-white/[0.05]"
                  >
                    <div className="my-auto flex h-[46px] w-[46px] shrink-0 items-center justify-center overflow-hidden bg-[var(--surface-hover)] [clip-path:var(--gba-cut)] dark:bg-[var(--surface-card)]">
                      <div className="scale-[1.22]">
                        <GroupChannelAvatar
                          channel={channel}
                          members={members}
                          agentAvatarIndex={agentAvatarIndex}
                          size="xl"
                        />
                      </div>
                    </div>

                    <div className="ml-3 flex min-w-0 flex-1 flex-col justify-center border-b border-black/[0.06] py-3 pr-4 dark:border-white/[0.06]">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-[16px] font-medium text-foreground">
                          {display.title}
                        </span>
                        {timeText && (
                          <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground/75">
                            {timeText}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 truncate text-[13px] text-muted-foreground">{preview}</p>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
});

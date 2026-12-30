import { useState } from 'react';
import { AlertTriangle, Info, Play } from 'lucide-react';

import type { GroupChannelSummary } from '@/shared/types';
import { PixelCloseIcon } from '@/shared/ui';

export type GroupChatInlineDeliveryStatus = {
  tone: 'info' | 'warning' | 'error';
  message: string;
};

export type GroupChatInlineStatusBannerProps = {
  activeChannel: GroupChannelSummary;
  activeChannelId: string;
  onResumeAutoWakeup?: (channelId: string) => Promise<unknown>;
  deliveryStatus?: GroupChatInlineDeliveryStatus | null;
  onDismissDeliveryStatus?: () => void;
};

/**
 * Lightweight inline status strip below `GroupChatHeader`:
 * - Surfaces mutual-wakeup circuit-breaker state (`autoWakePausedAt`) with one-click recovery;
 * - Surfaces concise delivery/routing feedback when active;
 * - Renders `null` when both states are clear (zero visual clutter in normal chats).
 */
export function GroupChatInlineStatusBanner({
  activeChannel,
  activeChannelId,
  onResumeAutoWakeup,
  deliveryStatus = null,
  onDismissDeliveryStatus,
}: GroupChatInlineStatusBannerProps) {
  const [resumingChannelId, setResumingChannelId] = useState<string | null>(null);
  const [resumeErrorByChannel, setResumeErrorByChannel] = useState<{
    channelId: string;
    message: string;
  } | null>(null);

  const isAutoWakePaused = Boolean(activeChannel.autoWakePausedAt);
  const isResumingAutoWake = resumingChannelId === activeChannelId;
  const resumeAutoWakeError =
    resumeErrorByChannel?.channelId === activeChannelId ? resumeErrorByChannel.message : null;

  if (!isAutoWakePaused && !deliveryStatus) {
    return null;
  }

  const handleResume = async () => {
    if (!onResumeAutoWakeup || isResumingAutoWake) return;
    setResumingChannelId(activeChannelId);
    setResumeErrorByChannel(null);
    try {
      await onResumeAutoWakeup(activeChannelId);
    } catch (err) {
      setResumeErrorByChannel({
        channelId: activeChannelId,
        message: err instanceof Error ? err.message : '恢复自动唤醒失败',
      });
    } finally {
      setResumingChannelId((current) => (current === activeChannelId ? null : current));
    }
  };

  const deliveryAccent =
    deliveryStatus?.tone === 'error'
      ? '#D73447'
      : deliveryStatus?.tone === 'warning'
        ? 'var(--gba-gold-text, #975800)'
        : 'var(--gba-blue, #2563EB)';

  return (
    <div data-testid="group-chat-inline-status-banner" className="shrink-0">
      {isAutoWakePaused && (
        <div
          data-testid="chat-auto-wake-paused-banner"
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2 text-xs"
          style={{
            borderColor: 'color-mix(in srgb, var(--gba-gold-fill, #F0AE25) 38%, transparent)',
            backgroundColor: 'color-mix(in srgb, var(--gba-gold-fill, #F0AE25) 14%, var(--surface-chat))',
            color: 'var(--gba-gold-text, #975800)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--gba-gold-text, #975800)' }}
              aria-hidden="true"
            />
            <span className="min-w-0 font-medium">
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
                onClick={() => void handleResume()}
                className="inline-flex shrink-0 items-center gap-1 border px-2.5 py-1 text-[11px] font-semibold transition-colors [clip-path:var(--gba-cut-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] disabled:cursor-not-allowed disabled:opacity-55"
                style={{
                  borderColor: 'color-mix(in srgb, var(--gba-gold-text, #975800) 35%, transparent)',
                  backgroundColor: 'color-mix(in srgb, var(--surface-card) 86%, transparent)',
                  color: 'var(--gba-gold-text, #975800)',
                }}
              >
                <Play className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{isResumingAutoWake ? '恢复中…' : '恢复自动唤醒'}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {deliveryStatus && (
        <div
          data-testid="chat-inline-delivery-status"
          role={deliveryStatus.tone === 'error' ? 'alert' : 'status'}
          className="flex items-center justify-between gap-2 border-b px-5 py-1.5 text-[11px]"
          style={{
            borderColor: `color-mix(in srgb, ${deliveryAccent} 28%, transparent)`,
            backgroundColor: `color-mix(in srgb, ${deliveryAccent} 9%, var(--surface-chat))`,
            color: deliveryAccent,
          }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {deliveryStatus.tone === 'info' ? (
              <Info className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span className="truncate font-medium">{deliveryStatus.message}</span>
          </div>

          {onDismissDeliveryStatus && (
            <button
              type="button"
              data-testid="chat-inline-delivery-status-dismiss"
              aria-label="关闭状态提示"
              onClick={onDismissDeliveryStatus}
              className="flex h-5 w-5 shrink-0 items-center justify-center transition-opacity hover:opacity-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
            >
              <PixelCloseIcon className="h-2.5 w-2.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

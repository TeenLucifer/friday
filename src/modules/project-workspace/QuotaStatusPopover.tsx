import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, RefreshCw } from 'lucide-react';

import { QUOTA_PROVIDER_ORDER } from '@shared/quota-contract';
import type { ProviderQuotaSnapshot, QuotaWindowSnapshot } from '@/shared/types';
import {
  LLMProviderLogo,
  PixelCloseIcon,
  restoreFocusSafely,
  useOverlayLayer,
} from '@/shared/ui';

export type StatusBarQuotaPercentMode = 'remaining' | 'used';

export type QuotaStatusPopoverProps = {
  open: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  nodeName: string;
  offline: boolean;
  items: readonly ProviderQuotaSnapshot[];
  percentMode: StatusBarQuotaPercentMode;
  isRefreshing: boolean;
  queriedAt: string | null | undefined;
  error: string | null;
  onRefresh: () => void;
  onOpenQuotaBoard?: () => void;
};

type QuotaSeverityTone = 'healthy' | 'warning' | 'critical';

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/** Resolves clamped 0-100 display percent honoring `remaining` / `used` mode while severity always tracks remaining headroom. */
export function resolveStatusQuotaWindowDisplay(
  windowItem: Pick<QuotaWindowSnapshot, 'remainingPercent' | 'usedPercent'>,
  mode: StatusBarQuotaPercentMode,
): { displayPercent: number; remainingPercent: number; tone: QuotaSeverityTone } {
  const remainingPercent = clampPercent(windowItem.remainingPercent);
  const displayPercent =
    mode === 'remaining'
      ? remainingPercent
      : typeof windowItem.usedPercent === 'number' && Number.isFinite(windowItem.usedPercent)
        ? clampPercent(windowItem.usedPercent)
        : clampPercent(100 - remainingPercent);
  const tone: QuotaSeverityTone =
    remainingPercent >= 20 ? 'healthy' : remainingPercent >= 10 ? 'warning' : 'critical';
  return { displayPercent, remainingPercent, tone };
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

/** Formats an ISO reset timestamp into a concise countdown label (`46m`, `4h47m`, `5d22h`, `即将重置`). */
function formatStatusResetCountdown(
  resetAt: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!resetAt) return null;
  const targetMs = Date.parse(resetAt);
  if (Number.isNaN(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 60_000) return '即将重置';
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d${padTwo(hours)}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h${padTwo(minutes)}m` : `${hours}h`;
  return `${minutes}m`;
}

function formatUpdatedAgo(isoString: string | null | undefined, nowMs: number): string {
  if (!isoString) return '';
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 前`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h 前`;
  return `${Math.floor(diffHours / 24)}天前`;
}

function formatProviderTitle(item: ProviderQuotaSnapshot): string {
  if (item.provider === 'claude') return 'Claude Code';
  return item.displayName || item.provider.toUpperCase();
}

function resolveWindowShortLabel(groupName: string, windowItem: QuotaWindowSnapshot): string {
  const label = (windowItem.label ?? '').trim();
  const id = (windowItem.id ?? '').trim().toLowerCase();
  const group = groupName.trim();
  if (windowItem.windowSeconds === 5 * 3600 || /(?:^|[_-])5h(?:$|[_-])/.test(id)) {
    return group && !label.toLowerCase().includes(group.toLowerCase()) && !/^codex$|^claude$/i.test(group)
      ? `${group} 5h`
      : '5h';
  }
  if (windowItem.windowSeconds === 7 * 24 * 3600 || /(?:^|[_-])week(?:ly)?(?:$|[_-])/.test(id)) {
    return group && !label.toLowerCase().includes(group.toLowerCase()) && !/^codex$|^claude$/i.test(group)
      ? `${group} 周`
      : '周';
  }
  return label || group || windowItem.id;
}

function getToneBarColor(tone: QuotaSeverityTone): string {
  if (tone === 'critical') return 'bg-[#D93848]';
  if (tone === 'warning') return 'bg-amber-500';
  return 'bg-emerald-500';
}

function getToneTextClass(tone: QuotaSeverityTone): string {
  if (tone === 'critical') return 'text-[#C62C3B] dark:text-[#FF7885]';
  if (tone === 'warning') return 'text-amber-700 dark:text-amber-400';
  return 'text-foreground';
}

function sortInstalledProviders(items: readonly ProviderQuotaSnapshot[]): ProviderQuotaSnapshot[] {
  return [...items]
    .filter((item) => item.installed !== false)
    .sort((a, b) => {
      const idxA = QUOTA_PROVIDER_ORDER.indexOf(a.provider);
      const idxB = QUOTA_PROVIDER_ORDER.indexOf(b.provider);
      const orderA = idxA >= 0 ? idxA : 999;
      const orderB = idxB >= 0 ? idxB : 999;
      return orderA - orderB;
    });
}

/** Inner popover content mounted only while open so countdown clocks initialize fresh on every open. */
function QuotaStatusPopoverBody({
  onClose,
  triggerRef,
  nodeName,
  offline,
  items,
  percentMode,
  isRefreshing,
  queriedAt,
  error,
  onRefresh,
  onOpenQuotaBoard,
}: Omit<QuotaStatusPopoverProps, 'open'>) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  // Ticks every 30s while open so reset countdowns and relative updated timestamps stay fresh.
  const [nowMs, setNowMs] = useState(() => Date.now());

  const handleCloseWithFocusReturn = useCallback(() => {
    onClose();
    restoreFocusSafely(triggerRef.current);
  }, [onClose, triggerRef]);

  useOverlayLayer({
    open: true,
    kind: 'popover',
    closeOnEscape: true,
    onClose: handleCloseWithFocusReturn,
  });

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        (target && popoverRef.current?.contains(target))
        || (target && triggerRef.current?.contains(target))
      ) {
        return;
      }
      onClose();
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [onClose, triggerRef]);

  if (typeof document === 'undefined') {
    return null;
  }

  const installedItems = sortInstalledProviders(items);
  const updatedText = formatUpdatedAgo(queriedAt, nowMs);

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={`实时额度 · ${nodeName}`}
      data-testid="quota-status-popover"
      data-overlay-managed="true"
      data-overlay-kind="popover"
      data-escape-layer="quota-status-popover"
      className="friday-gba-menu friday-gba-step-enter fixed bottom-[34px] left-3 z-[9850] flex max-h-[min(70vh,480px)] w-[360px] max-w-[calc(100vw-24px)] flex-col overflow-hidden text-popover-foreground"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <span className="truncate">实时额度 · {nodeName}</span>
            <span
              data-testid="quota-status-popover-mode-badge"
              className="shrink-0 rounded-sm bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-primary dark:text-[var(--gba-blue)]"
            >
              {percentMode === 'used' ? '已用 %' : '剩余 %'}
            </span>
          </div>
          {updatedText && (
            <p className="mt-0.5 text-[10px] text-muted-foreground">
              {isRefreshing ? '刷新中…' : `${updatedText}更新`}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="quota-status-popover-refresh"
            aria-label="刷新实时额度"
            title="刷新实时额度"
            disabled={isRefreshing || offline}
            onClick={onRefresh}
            className="friday-gba-btn-secondary inline-flex h-6 w-6 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-45"
          >
            <RefreshCw className={`h-3 w-3 ${isRefreshing ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            data-testid="quota-status-popover-close"
            aria-label="关闭额度悬浮窗"
            onClick={handleCloseWithFocusReturn}
            className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 py-2.5">
        {offline ? (
          <p data-testid="quota-status-popover-offline" className="py-4 text-center text-xs text-muted-foreground">
            当前节点离线，暂无法刷新额度
          </p>
        ) : error && installedItems.length === 0 ? (
          <p data-testid="quota-status-popover-error" className="py-4 text-center text-xs text-muted-foreground">
            {error}
          </p>
        ) : installedItems.length === 0 ? (
          <p data-testid="quota-status-popover-empty" className="py-4 text-center text-xs text-muted-foreground">
            当前节点尚未检测到已安装引擎
          </p>
        ) : (
          installedItems.map((item) => {
            const windows = (item.groups ?? []).flatMap((group) =>
              group.windows.map((w) => ({ group, window: w })),
            );
            const activeAccount = item.accountPool?.accounts.find((a) => a.isActive);
            const accountHint = activeAccount?.label || item.activeAccountLabel || item.planLabel || null;

            return (
              <div
                key={`${item.nodeId}-${item.provider}`}
                data-testid={`quota-status-popover-provider-${item.provider}`}
                className="space-y-1.5 rounded-sm border border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--surface-hover)_35%,transparent)] px-2.5 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <LLMProviderLogo provider={item.provider} className="h-4 w-4 shrink-0" />
                    <span className="truncate text-xs font-semibold text-foreground">
                      {formatProviderTitle(item)}
                    </span>
                  </div>
                  {accountHint && (
                    <span className="max-w-[140px] truncate text-[10px] text-muted-foreground" title={accountHint}>
                      {accountHint}
                    </span>
                  )}
                </div>

                {item.status === 'auth_expired' ? (
                  <p className="text-[11px] font-medium text-[#C62C3B] dark:text-[#FF7885]">
                    登录态已过期，请前往额度页重新登录
                  </p>
                ) : item.status === 'unconfigured' ? (
                  <p className="text-[11px] text-muted-foreground">尚未登录或配置账号</p>
                ) : windows.length > 0 ? (
                  <div className="space-y-1.5">
                    {windows.map(({ group, window: w }) => {
                      const { displayPercent, tone } = resolveStatusQuotaWindowDisplay(w, percentMode);
                      const countdown = formatStatusResetCountdown(w.resetAt, nowMs);
                      const rowLabel = resolveWindowShortLabel(group.name, w);
                      return (
                        <div key={`${group.name}-${w.id}`} className="space-y-0.5">
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="min-w-0 truncate text-muted-foreground">{rowLabel}</span>
                            <div className="flex shrink-0 items-center gap-1.5 font-mono">
                              {countdown && (
                                <span
                                  data-testid={`quota-status-reset-${item.provider}-${w.id}`}
                                  className="text-[10px] text-muted-foreground"
                                >
                                  {countdown}
                                </span>
                              )}
                              <span
                                data-testid={`quota-status-pct-${item.provider}-${w.id}`}
                                data-tone={tone}
                                className={`font-semibold ${getToneTextClass(tone)}`}
                              >
                                {displayPercent}%
                              </span>
                            </div>
                          </div>
                          <div className="h-[5px] w-full overflow-hidden rounded-[1px] bg-[color-mix(in_srgb,hsl(var(--foreground))_10%,transparent)]">
                            <div
                              data-testid={`quota-status-bar-${item.provider}-${w.id}`}
                              data-tone={tone}
                              className={`h-full transition-[width] duration-200 ${getToneBarColor(tone)}`}
                              style={{ width: `${displayPercent}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : Array.isArray(item.balances) && item.balances.length > 0 ? (
                  <div className="flex flex-wrap gap-2 text-[11px] text-muted-foreground">
                    {item.balances.map((b, idx) => (
                      <span key={`${b.currency}-${idx}`} className="font-mono text-foreground">
                        {b.amount !== null ? `${b.amount} ${b.currency}` : b.currency}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    {item.status === 'unsupported' ? '当前接入方式无额度接口' : '暂无可用额度数据'}
                  </p>
                )}
              </div>
            );
          })
        )}
      </div>

      {onOpenQuotaBoard && (
        <div className="flex items-center justify-end border-t border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-3 py-1.5">
          <button
            type="button"
            data-testid="quota-status-popover-open-board"
            onClick={() => {
              onClose();
              onOpenQuotaBoard();
            }}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline dark:text-[var(--gba-blue)]"
          >
            打开完整额度管理
            <ArrowUpRight className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}

/** Rendered by DesktopStatusBar to display per-provider quota progress bars, reset countdowns, and a one-click refresh for the active node. */
export default function QuotaStatusPopover({ open, ...rest }: QuotaStatusPopoverProps) {
  if (!open) return null;
  return <QuotaStatusPopoverBody {...rest} />;
}

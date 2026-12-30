import {
  buildQuotaRowTooltip,
  formatBalanceMeta,
  formatCompactQuotaRowLabel,
  formatCompactResetCountdown,
  formatResetClock,
  formatResetCountdown,
  getQuotaBarTone,
  resolveQuotaWindowDisplayPercent,
  type QuotaBarTone,
  type QuotaPercentDisplayMode,
} from '@/modules/sidebar/utils/quotaFormat';
import type {
  QuotaBalanceSnapshot,
  QuotaGroupSnapshot,
  QuotaProviderId,
  QuotaStatus,
} from '@/shared/types';

function getBarFillClass(tone: QuotaBarTone): string {
  if (tone === 'healthy') return 'bg-primary';
  if (tone === 'warning') return 'bg-amber-500';
  return 'bg-rose-500';
}

function getPercentTextClass(tone: QuotaBarTone): string {
  if (tone === 'warning') return 'text-[var(--gba-gold-text)] dark:text-amber-400';
  if (tone === 'critical') return 'text-rose-600 dark:text-rose-400';
  return 'text-foreground/90';
}

export type QuotaCompactMetricsProps = {
  provider: QuotaProviderId;
  status: QuotaStatus;
  groups: QuotaGroupSnapshot[];
  balances: QuotaBalanceSnapshot[];
  errorMessage?: string | null;
  nowMs: number;
  /** Controls whether progress bars and percentages show remaining headroom or consumed usage. */
  percentMode?: QuotaPercentDisplayMode;
  /** Prefix for window/balance `data-testid`s: defaults to `quota` for active card, or `quota-standby-<id>` for standby rows. */
  testIdPrefix?: string;
  mutedTestId?: string;
  errorTestId?: string;
  retryTestId?: string;
  emptyHint?: string;
  isRefreshing?: boolean;
  onRetry?: () => void;
};

/**
 * Shared compact cc-switch style quota bar & balance renderer used uniformly by
 * active account highlight boxes, standby account items, and non-pool provider cards.
 * Never renders verbose AGY group titles or model lists inline (moves model details to row tooltips).
 */
export default function QuotaCompactMetrics({
  provider,
  status,
  groups,
  balances,
  errorMessage,
  nowMs,
  percentMode = 'remaining',
  testIdPrefix = 'quota',
  mutedTestId,
  errorTestId,
  retryTestId,
  emptyHint = '暂无额度明细',
  isRefreshing = false,
  onRetry,
}: QuotaCompactMetricsProps) {
  if (status === 'unsupported' || status === 'unconfigured') {
    return (
      <div data-testid={mutedTestId} className="text-xs text-muted-foreground">
        <p className="leading-relaxed">
          {status === 'unsupported' ? '当前通道不支持额度查询' : '未检测到本地配置'}
        </p>
      </div>
    );
  }

  if (status !== 'ok') {
    return (
      <div data-testid={errorTestId} className="flex items-start justify-between gap-2.5 text-xs">
        <p className="min-w-0 flex-1 break-words leading-relaxed text-rose-600/90 dark:text-rose-400/90">
          {errorMessage?.trim()
            || (status === 'auth_expired' ? '登录凭证已过期，请重新登录' : '额度查询失败')}
        </p>
        {onRetry && (
          <button
            type="button"
            data-testid={retryTestId}
            disabled={isRefreshing}
            onClick={onRetry}
            className="friday-gba-btn-secondary shrink-0 px-2 py-0.5 text-[11px] font-medium disabled:opacity-45"
          >
            重试
          </button>
        )}
      </div>
    );
  }

  const rows = groups.flatMap((group, groupIdx) =>
    group.windows.map((windowItem, winIdx) => {
      const clampedPercent = resolveQuotaWindowDisplayPercent(windowItem, percentMode);
      const tone = getQuotaBarTone(windowItem.remainingPercent);
      const compactCountdown = formatCompactResetCountdown(windowItem.resetAt, nowMs);
      const fullCountdown = formatResetCountdown(windowItem.resetAt, nowMs);
      const resetClock = formatResetClock(windowItem.resetAt, nowMs);
      const primaryReset = compactCountdown || resetClock;
      const resetTooltip = fullCountdown && resetClock ? `${fullCountdown} · ${resetClock}` : primaryReset;
      const rowTooltip = buildQuotaRowTooltip(group, windowItem, nowMs);
      const shortLabel = formatCompactQuotaRowLabel(provider, group, windowItem);
      return {
        key: `${group.name || 'g'}-${groupIdx}-${windowItem.id || winIdx}`,
        id: windowItem.id,
        shortLabel,
        clampedPercent,
        tone,
        primaryReset,
        resetTooltip,
        rowTooltip,
      };
    }),
  );

  const hasAnyReset = rows.some((row) => Boolean(row.primaryReset));
  const labelWidthClass = rows.every((row) => row.shortLabel.length <= 3) ? 'w-[32px]' : 'w-[78px]';

  if (rows.length === 0 && balances.length === 0) {
    return <p className="text-[11px] text-muted-foreground">{emptyHint}</p>;
  }

  return (
    <div className="space-y-2">
      {rows.length > 0 && (
        <div className="space-y-2">
          {rows.map((row) => (
            <div
              key={row.key}
              data-testid={`${testIdPrefix}-window-${row.id}`}
              data-percent-mode={percentMode}
              title={row.rowTooltip || undefined}
              className="flex items-center gap-2 text-xs tabular-nums leading-4"
            >
              <span className={`${labelWidthClass} shrink-0 truncate font-medium text-muted-foreground`}>
                {row.shortLabel}
              </span>
              <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--gba-slot)]">
                <div
                  data-testid={`${testIdPrefix}-window-bar-${row.id}`}
                  data-tone={row.tone}
                  className={`h-full rounded-full transition-[width] duration-200 ${getBarFillClass(row.tone)}`}
                  style={{ width: `${row.clampedPercent}%` }}
                />
              </div>
              <span
                data-testid={`${testIdPrefix}-window-pct-${row.id}`}
                data-tone={row.tone}
                className={`w-[34px] shrink-0 text-right font-semibold ${getPercentTextClass(row.tone)}`}
              >
                {row.clampedPercent}%
              </span>
              {hasAnyReset && (
                <span className="w-[46px] shrink-0 truncate text-right text-[11px] text-muted-foreground">
                  {row.primaryReset ? (
                    <span
                      data-testid={`${testIdPrefix}-window-reset-${row.id}`}
                      title={row.resetTooltip || undefined}
                    >
                      {row.primaryReset}
                    </span>
                  ) : null}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {balances.length > 0 && (
        <div
          className={
            rows.length > 0
              ? 'space-y-1.5 border-t border-[var(--surface-hairline)] pt-2'
              : 'space-y-1.5'
          }
        >
          {balances.map((balance, idx) => {
            const { label, note } = formatBalanceMeta(balance);
            return (
              <div
                key={`${balance.currency}-${idx}`}
                data-testid={`${testIdPrefix}-balance-${balance.currency.toLowerCase()}`}
                className="flex items-baseline justify-between gap-2 text-xs tabular-nums"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="text-muted-foreground">{label}</span>
                  {note && (
                    <span className="rounded bg-[var(--surface-hover)] px-1 py-0.5 text-[10px] leading-none text-muted-foreground dark:bg-[var(--surface-active)]">
                      {note}
                    </span>
                  )}
                </div>
                <span className="shrink-0 text-sm font-semibold tracking-tight text-foreground">
                  {balance.display}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

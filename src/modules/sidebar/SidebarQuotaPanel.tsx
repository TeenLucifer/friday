import { useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';

import { useQuotaSnapshot } from '@/modules/sidebar/hooks/useQuotaSnapshot';
import {
  formatEndpointHost,
  formatRelativeUpdatedAt,
  formatResetCountdown,
  getQuotaBarTone,
  sortQuotaItems,
  type QuotaBarTone,
} from '@/modules/sidebar/utils/quotaFormat';
import { formatPlatformBadge, isRemoteNodeId } from '@/shared/nodeRouting';
import type {
  ProviderQuotaSnapshot,
  QuotaBalanceSnapshot,
  QuotaWindowSnapshot,
} from '@/shared/types';

function getBarFillClass(tone: QuotaBarTone): string {
  if (tone === 'healthy') return 'bg-emerald-500';
  if (tone === 'warning') return 'bg-amber-500';
  return 'bg-rose-500';
}

function getPercentTextClass(tone: QuotaBarTone): string {
  if (tone === 'warning') return 'text-amber-600 dark:text-amber-400';
  if (tone === 'critical') return 'text-rose-600 dark:text-rose-400';
  return 'text-foreground';
}

function QuotaWindowRow({
  windowItem,
  nowMs,
}: {
  windowItem: QuotaWindowSnapshot;
  nowMs: number;
}) {
  const clampedPercent = Math.max(0, Math.min(100, Math.round(windowItem.remainingPercent)));
  const tone = getQuotaBarTone(windowItem.remainingPercent);
  const countdown = formatResetCountdown(windowItem.resetAt, nowMs);

  return (
    <div data-testid={`quota-window-${windowItem.id}`} className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-[11px] leading-tight">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate text-muted-foreground">{windowItem.label}</span>
          <span
            data-testid={`quota-window-pct-${windowItem.id}`}
            data-tone={tone}
            className={`shrink-0 font-medium tabular-nums ${getPercentTextClass(tone)}`}
          >
            剩 {clampedPercent}%
          </span>
        </div>
        {countdown && (
          <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground/85">
            {countdown}
          </span>
        )}
      </div>
      <div className="h-1 w-full overflow-hidden rounded-full bg-muted/80">
        <div
          data-testid={`quota-window-bar-${windowItem.id}`}
          data-tone={tone}
          className={`h-full rounded-full transition-[width] duration-200 ${getBarFillClass(tone)}`}
          style={{ width: `${clampedPercent}%` }}
        />
      </div>
    </div>
  );
}

function QuotaBalanceRow({ balance }: { balance: QuotaBalanceSnapshot }) {
  const isCredits = balance.currency.trim().toLowerCase() === 'credits';
  const label = isCredits ? 'Credits' : '余额';

  return (
    <div
      data-testid={`quota-balance-${balance.currency.toLowerCase()}`}
      className="flex items-baseline justify-between gap-2 text-[11px] leading-tight"
    >
      <div className="flex min-w-0 items-baseline gap-1.5">
        <span className="shrink-0 text-muted-foreground">{label}</span>
        {balance.note && (
          <span className="truncate text-[10px] text-muted-foreground/75" title={balance.note}>
            {balance.note}
          </span>
        )}
      </div>
      <span className="shrink-0 font-medium tabular-nums text-foreground">
        {balance.display}
      </span>
    </div>
  );
}

function ProviderQuotaSection({
  item,
  nowMs,
  isRefreshing,
  onRetry,
}: {
  item: ProviderQuotaSnapshot;
  nowMs: number;
  isRefreshing: boolean;
  onRetry: () => void;
}) {
  const platformBadge = formatPlatformBadge(item.platform, isRemoteNodeId(item.nodeId));
  const endpointHost = formatEndpointHost(item.endpoint);
  const itemKey = `${item.provider}-${item.nodeId}`;

  return (
    <section
      data-testid={`quota-provider-section-${itemKey}`}
      data-provider={item.provider}
      data-status={item.status}
      className="space-y-2 py-3 first:pt-2 last:pb-3"
    >
      {/* Single-line provider header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[12px] font-semibold tracking-tight text-foreground">
            {item.displayName}
          </span>
          {item.planLabel && (
            <span className="truncate rounded-[2px] bg-muted/70 px-1 py-0.5 text-[10px] leading-none text-muted-foreground">
              {item.planLabel}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {item.stale && (
            <span
              data-testid={`quota-stale-badge-${itemKey}`}
              title="当前展示的是缓存数据"
              className="rounded-[2px] bg-amber-500/15 px-1 py-0.5 text-[9px] leading-none text-amber-600 dark:text-amber-400"
            >
              缓存
            </span>
          )}
          <span
            data-testid={`quota-platform-badge-${itemKey}`}
            title={item.nodeName || platformBadge}
            className="font-pixel shrink-0 rounded-[2px] border border-border/60 bg-muted/60 px-1 py-0.5 text-[9px] leading-none text-muted-foreground"
          >
            {platformBadge}
          </span>
        </div>
      </div>

      {/* Status-dependent body */}
      {item.status === 'ok' ? (
        <div className="space-y-2.5">
          {item.groups.map((group, groupIdx) => {
            const showGroupName = Boolean(
              group.name?.trim()
              && group.name.trim().toLowerCase() !== item.displayName.trim().toLowerCase(),
            );
            return (
              <div
                key={`${group.name || 'group'}-${groupIdx}`}
                className="space-y-1.5"
              >
                {showGroupName && (
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-[11px] font-medium text-muted-foreground">
                      {group.name}
                    </span>
                    {group.description && (
                      <span
                        className="truncate text-[10px] text-muted-foreground/70"
                        title={group.description}
                      >
                        {group.description}
                      </span>
                    )}
                  </div>
                )}
                <div className="space-y-1.5">
                  {group.windows.map((windowItem) => (
                    <QuotaWindowRow
                      key={windowItem.id}
                      windowItem={windowItem}
                      nowMs={nowMs}
                    />
                  ))}
                </div>
              </div>
            );
          })}

          {item.balances.length > 0 && (
            <div className={item.groups.length > 0 ? 'space-y-1 border-t border-border/40 pt-1.5' : 'space-y-1'}>
              {item.balances.map((balance, idx) => (
                <QuotaBalanceRow
                  key={`${balance.currency}-${idx}`}
                  balance={balance}
                />
              ))}
            </div>
          )}

          {item.groups.length === 0 && item.balances.length === 0 && (
            <p className="text-[11px] text-muted-foreground">暂无额度明细</p>
          )}
        </div>
      ) : item.status === 'unsupported' || item.status === 'unconfigured' ? (
        <div
          data-testid={`quota-muted-state-${itemKey}`}
          className="space-y-0.5 text-[11px] text-muted-foreground"
        >
          <p className="leading-snug">
            {item.errorMessage?.trim()
              || (item.status === 'unsupported' ? '当前通道不支持额度查询' : '未检测到本地配置')}
          </p>
          {endpointHost && (
            <p
              className="truncate font-mono text-[10px] text-muted-foreground/75"
              title={item.endpoint ?? undefined}
            >
              {endpointHost}
            </p>
          )}
        </div>
      ) : (
        <div
          data-testid={`quota-error-state-${itemKey}`}
          className="flex items-start justify-between gap-2 text-[11px]"
        >
          <p className="min-w-0 leading-snug text-rose-600/90 dark:text-rose-400/90">
            {item.errorMessage?.trim()
              || (item.status === 'auth_expired' ? '登录凭证已过期，请重新登录' : '额度查询失败')}
          </p>
          <button
            type="button"
            data-testid={`quota-retry-btn-${itemKey}`}
            disabled={isRefreshing}
            onClick={onRetry}
            className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-45"
          >
            重试
          </button>
        </div>
      )}
    </section>
  );
}

/** Compact header controls (relative update time + refresh button) reusable in desktop SidebarHeader. */
export function SidebarQuotaHeaderActions() {
  const { data, isRefreshing, refresh } = useQuotaSnapshot({ autoFetch: false, pollIntervalMs: 0 });
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const updatedLabel = formatRelativeUpdatedAt(data?.queriedAt, nowMs);

  return (
    <div className="flex items-center gap-1">
      {updatedLabel && (
        <span
          data-testid="quota-updated-at"
          className="text-[10px] tabular-nums text-muted-foreground"
        >
          {updatedLabel}
        </span>
      )}
      <button
        type="button"
        data-testid="quota-refresh-btn"
        aria-label="刷新额度"
        title="刷新额度"
        disabled={isRefreshing}
        onClick={() => void refresh()}
        className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground disabled:opacity-50"
      >
        <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
      </button>
    </div>
  );
}

export type SidebarQuotaPanelProps = {
  /** Hides the panel's own top header bar when SidebarHeader already displays it on desktop. */
  hideHeader?: boolean;
};

/** Left-drawer panel displaying live Coding Agent quota snapshots (AGY / Codex / Claude). */
export default function SidebarQuotaPanel({ hideHeader = false }: SidebarQuotaPanelProps) {
  const { data, isLoading, isRefreshing, error, refresh } = useQuotaSnapshot({
    autoFetch: true,
    silent: false,
  });
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const items = data?.items;
  const sortedItems = useMemo(
    () => (items ? sortQuotaItems(items) : []),
    [items],
  );
  const updatedLabel = formatRelativeUpdatedAt(data?.queriedAt, nowMs);

  return (
    <div
      data-testid="sidebar-quota-panel"
      className="flex h-full min-h-0 flex-col bg-background/80"
    >
      {!hideHeader && (
        <div
          data-testid="quota-panel-header"
          className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3"
        >
          <span className="text-[12px] font-semibold tracking-tight text-foreground">额度</span>
          <div className="flex items-center gap-1.5">
            {updatedLabel && (
              <span
                data-testid="quota-updated-at"
                className="text-[10px] tabular-nums text-muted-foreground"
              >
                {updatedLabel}
              </span>
            )}
            <button
              type="button"
              data-testid="quota-refresh-btn"
              aria-label="刷新额度"
              title="刷新额度"
              disabled={isRefreshing}
              onClick={() => void refresh()}
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-3">
        {isLoading && !data ? (
          <div data-testid="quota-loading-skeleton" className="divide-y divide-border/50">
            {[0, 1, 2].map((index) => (
              <div key={index} className="space-y-2 py-3">
                <div className="flex items-center justify-between">
                  <div className="h-3 w-16 animate-pulse rounded bg-muted/70" />
                  <div className="h-3 w-8 animate-pulse rounded bg-muted/60" />
                </div>
                <div className="h-1 w-full animate-pulse rounded-full bg-muted/70" />
                <div className="h-1 w-4/5 animate-pulse rounded-full bg-muted/60" />
              </div>
            ))}
          </div>
        ) : error && !data ? (
          <div
            data-testid="quota-top-error"
            className="flex flex-col items-start gap-2 py-4 text-[11px]"
          >
            <p className="text-rose-600/90 dark:text-rose-400/90">{error}</p>
            <button
              type="button"
              data-testid="quota-top-retry-btn"
              disabled={isRefreshing}
              onClick={() => void refresh()}
              className="rounded border border-border/70 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
            >
              重试
            </button>
          </div>
        ) : sortedItems.length === 0 ? (
          <div
            data-testid="quota-empty-state"
            className="py-6 text-center text-[11px] text-muted-foreground"
          >
            暂未检测到可用的 Coding Agent 额度信息
          </div>
        ) : (
          <div className="divide-y divide-border/50">
            {sortedItems.map((item) => (
              <ProviderQuotaSection
                key={`${item.provider}:${item.nodeId}`}
                item={item}
                nowMs={nowMs}
                isRefreshing={isRefreshing}
                onRetry={() => void refresh()}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

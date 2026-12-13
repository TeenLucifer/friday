import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';

import { isNodeOnline, NodePillSwitcher, useNodes } from '@/modules/nodes';
import { useQuotaSnapshot } from '@/modules/sidebar/hooks/useQuotaSnapshot';
import {
  formatBalanceMeta,
  formatEndpointHost,
  formatQuotaGroupDescription,
  formatRelativeUpdatedAt,
  formatResetClock,
  formatResetCountdown,
  getQuotaBarTone,
  getQuotaGridClassName,
  shouldDisplayQuotaCard,
  shouldShowGroupHeader,
  sortQuotaItems,
  type QuotaBarTone,
} from '@/modules/sidebar/utils/quotaFormat';
import { formatPlatformBadge, isLocalNode, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import type {
  ProviderQuotaSnapshot,
  QuotaBalanceSnapshot,
  QuotaWindowSnapshot,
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
  const resetClock = formatResetClock(windowItem.resetAt, nowMs);
  const primaryReset = countdown || resetClock;
  const resetTooltip = countdown && resetClock ? `${countdown} · ${resetClock}` : primaryReset;

  return (
    <div data-testid={`quota-window-${windowItem.id}`} className="space-y-2.5">
      <div className="flex items-baseline justify-between gap-3 text-[14px] leading-[20px]">
        <span className="min-w-0 truncate font-medium text-foreground/90">{windowItem.label}</span>
        <span
          data-testid={`quota-window-pct-${windowItem.id}`}
          data-tone={tone}
          className={`shrink-0 font-semibold tabular-nums ${getPercentTextClass(tone)}`}
        >
          剩 {clampedPercent}%
        </span>
      </div>
      <div className="h-[9px] w-full overflow-hidden bg-[var(--gba-slot)]">
        <div
          data-testid={`quota-window-bar-${windowItem.id}`}
          data-tone={tone}
          className={`h-full transition-[width] duration-200 ${getBarFillClass(tone)}`}
          style={{ width: `${clampedPercent}%` }}
        />
      </div>
      {primaryReset && (
        <div
          data-testid={`quota-window-reset-${windowItem.id}`}
          title={resetTooltip || undefined}
          className="text-[12px] leading-[17px] tabular-nums text-muted-foreground"
        >
          {primaryReset}
        </div>
      )}
    </div>
  );
}

function QuotaBalanceMetric({ balance }: { balance: QuotaBalanceSnapshot }) {
  const { label, note } = formatBalanceMeta(balance);

  return (
    <div
      data-testid={`quota-balance-${balance.currency.toLowerCase()}`}
      className="flex items-baseline justify-between gap-3"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        {note && (
          <span className="rounded-md bg-[var(--surface-hover)] px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground dark:bg-[var(--surface-active)]">
            {note}
          </span>
        )}
      </div>
      <span className="shrink-0 text-xl font-semibold tabular-nums tracking-tight text-foreground">
        {balance.display}
      </span>
    </div>
  );
}

function ProviderQuotaCard({
  item,
  nowMs,
  isRefreshing,
  onRetry,
  showPlatformBadge = false,
}: {
  item: ProviderQuotaSnapshot;
  nowMs: number;
  isRefreshing: boolean;
  onRetry: () => void;
  showPlatformBadge?: boolean;
}) {
  const platformBadge = formatPlatformBadge(item.platform, isRemoteNode(item.nodeId));
  const endpointHost = formatEndpointHost(item.endpoint);
  const itemKey = `${item.provider}-${item.nodeId}`;

  return (
    <section
      data-testid={`quota-provider-section-${itemKey}`}
      data-provider={item.provider}
      data-status={item.status}
      className="friday-gba-card flex flex-col gap-6 px-[22px] py-6"
    >
      {/* Card Header: 18px Provider + Plan on left, Machine / Stale inline on right */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-[18px] font-semibold leading-[26px] tracking-tight text-foreground">
            {item.displayName}
          </h2>
          {item.planLabel && (
            <span className="rounded-sm bg-[var(--surface-hover)] px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground dark:bg-[var(--surface-active)]">
              {item.planLabel}
            </span>
          )}
        </div>

        <div className="flex min-w-0 shrink-0 items-center gap-2">
          {item.nodeName && (
            <span
              data-testid={`quota-node-name-${itemKey}`}
              title={item.nodeName}
              className="max-w-[160px] truncate text-xs text-muted-foreground"
            >
              {item.nodeName}
            </span>
          )}
          {item.stale && (
            <span
              data-testid={`quota-stale-badge-${itemKey}`}
              title="当前展示的是缓存数据"
              className="rounded-sm bg-[var(--gba-warm)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-[var(--gba-gold-text)]"
            >
              缓存
            </span>
          )}
          {showPlatformBadge && (
            <span
              data-testid={`quota-platform-badge-${itemKey}`}
              title={item.nodeName || platformBadge}
              className="font-pixel shrink-0 rounded-sm bg-[var(--surface-hover)] px-1.5 py-0.5 text-[10px] uppercase leading-none text-muted-foreground dark:bg-[var(--surface-active)]"
            >
              {platformBadge}
            </span>
          )}
        </div>
      </div>

      {/* Status-dependent Body */}
      {item.status === 'ok' ? (
        <div className="flex flex-1 flex-col space-y-4">
          {item.groups.length > 0 && (
            <div className="space-y-4">
              {item.groups.map((group, groupIdx) => {
                const showName = shouldShowGroupHeader(group.name, item);
                const description = formatQuotaGroupDescription(group.description);

                return (
                  <div
                    key={`${group.name || 'group'}-${groupIdx}`}
                    className={groupIdx > 0 ? 'space-y-2.5 border-t border-[var(--surface-hairline)] pt-3.5' : 'space-y-2.5'}
                  >
                    {(showName || description) && (
                      <div className="space-y-0.5">
                        {showName && (
                          <div className="text-[13px] font-medium text-foreground">
                            {group.name}
                          </div>
                        )}
                        {description && (
                          <p className="text-[11px] leading-relaxed text-muted-foreground">
                            {description}
                          </p>
                        )}
                      </div>
                    )}
                    <div className="space-y-6">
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
            </div>
          )}

          {item.balances.length > 0 && (
            <div
              className={
                item.groups.length > 0
                  ? 'space-y-2.5 border-t border-[var(--surface-hairline)] pt-3.5'
                  : 'space-y-2.5'
              }
            >
              {item.balances.map((balance, idx) => (
                <QuotaBalanceMetric
                  key={`${balance.currency}-${idx}`}
                  balance={balance}
                />
              ))}
            </div>
          )}

          {item.groups.length === 0 && item.balances.length === 0 && (
            <p className="text-xs text-muted-foreground">暂无额度明细</p>
          )}
        </div>
      ) : item.status === 'unsupported' || item.status === 'unconfigured' ? (
        <div
          data-testid={`quota-muted-state-${itemKey}`}
          className="space-y-1 text-xs text-muted-foreground"
        >
          <p className="leading-relaxed">
            {item.errorMessage?.trim()
              || (item.status === 'unsupported' ? '当前通道不支持额度查询' : '未检测到本地配置')}
          </p>
          {endpointHost && (
            <p
              className="break-all font-mono text-[11px] text-muted-foreground/80"
              title={endpointHost}
            >
              {endpointHost}
            </p>
          )}
        </div>
      ) : (
        <div
          data-testid={`quota-error-state-${itemKey}`}
          className="flex items-start justify-between gap-3 text-xs"
        >
          <p className="min-w-0 leading-relaxed text-rose-600/90 dark:text-rose-400/90">
            {item.errorMessage?.trim()
              || (item.status === 'auth_expired' ? '登录凭证已过期，请重新登录' : '额度查询失败')}
          </p>
          <button
            type="button"
            data-testid={`quota-retry-btn-${itemKey}`}
            disabled={isRefreshing}
            onClick={onRetry}
            className="friday-gba-btn-secondary shrink-0 px-2.5 py-1 text-[11px] font-medium disabled:opacity-45"
          >
            重试
          </button>
        </div>
      )}
    </section>
  );
}

/** Wide-screen Dockview panel displaying live Coding Agent quota snapshots across installed CLIs. */
export default function QuotaBoardPanel() {
  const { selfPeerId, nodes, activeNodeId, setActiveNodeId } = useNodes();
  const normalizedActiveNodeId = useMemo(() => {
    const normalized = normalizePeerId(activeNodeId, selfPeerId);
    if (isLocalNode(normalized, selfPeerId)) return normalizePeerId(selfPeerId, normalized);
    const existsInPaired = nodes.some((node) => normalizePeerId(node.id, selfPeerId) === normalized);
    return existsInPaired ? normalized : selfPeerId;
  }, [activeNodeId, nodes, selfPeerId]);
  const activeNodeInfo = useMemo(
    () => nodes.find((node) => normalizePeerId(node.id, selfPeerId) === normalizedActiveNodeId),
    [nodes, normalizedActiveNodeId, selfPeerId],
  );
  const isActiveNodeOffline = Boolean(activeNodeInfo && !isNodeOnline(activeNodeInfo));
  const { data, isLoading, isRefreshing, error, refresh } = useQuotaSnapshot({
    autoFetch: true,
    silent: false,
  });
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [inactiveExpanded, setInactiveExpanded] = useState(false);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    setInactiveExpanded(false);
  }, [normalizedActiveNodeId]);

  const items = data?.items;
  const sortedItems = useMemo(
    () => (items ? sortQuotaItems(items) : []),
    [items],
  );

  const nodeItems = useMemo(
    () => sortedItems.filter((item) => normalizePeerId(item.nodeId, selfPeerId) === normalizedActiveNodeId),
    [normalizedActiveNodeId, selfPeerId, sortedItems],
  );

  const visibleItems = useMemo(
    () => nodeItems.filter(shouldDisplayQuotaCard),
    [nodeItems],
  );

  const activeItems = useMemo(
    () => visibleItems.filter((item) => item.status !== 'unsupported' && item.status !== 'unconfigured'),
    [visibleItems],
  );

  const inactiveItems = useMemo(
    () => visibleItems.filter((item) => item.status === 'unsupported' || item.status === 'unconfigured'),
    [visibleItems],
  );

  const gridClassName = useMemo(
    () => getQuotaGridClassName(activeItems.length),
    [activeItems.length],
  );

  const updatedLabel = formatRelativeUpdatedAt(data?.queriedAt, nowMs);
  const refreshTitle = updatedLabel ? `刷新额度 · ${updatedLabel}` : '刷新额度';

  return (
    <div
      data-testid="quota-board-panel"
      className="friday-gba-page-enter flex h-full min-h-0 flex-col overflow-hidden bg-[var(--surface-chat)]"
    >
      {/* Single-row 66px top toolbar aligned with C01 Workbench header */}
      <header className="flex h-[66px] shrink-0 items-center justify-between gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-[26px]">
        <div className="flex min-w-0 items-center gap-3">
          <h1 className="text-[16px] font-semibold tracking-tight text-foreground">额度</h1>

          <NodePillSwitcher
            selectedNodeId={normalizedActiveNodeId}
            onSelectNode={setActiveNodeId}
            ariaLabel="按节点筛选额度"
            testIdPrefix="quota-node-filter"
            containerTestId="quota-board-node-switcher"
          />
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          {updatedLabel && (
            <span
              data-testid="quota-updated-at"
              className="text-xs tabular-nums text-muted-foreground"
            >
              {updatedLabel}
            </span>
          )}
          <button
            type="button"
            data-testid="quota-refresh-btn"
            aria-label="刷新额度"
            title={refreshTitle}
            disabled={isRefreshing}
            onClick={() => void refresh()}
            className="friday-gba-btn-secondary inline-flex h-8 w-8 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      {/* 2-column 612px content-fit quota layout (1240px inner width at 1440px viewport, first card y=150px) */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1320px] px-5 pb-9 pt-9 lg:px-10">
          {isLoading && !data ? (
            <div
              data-testid="quota-loading-skeleton"
              className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2"
            >
              {[0, 1].map((index) => (
                <div
                  key={index}
                  className="friday-gba-card space-y-3 px-[22px] py-[18px]"
                >
                  <div className="flex items-center justify-between">
                    <div className="h-4 w-24 animate-pulse bg-[var(--surface-hover)] dark:bg-[var(--surface-active)]" />
                    <div className="h-4 w-16 animate-pulse bg-[var(--surface-hover)] dark:bg-[var(--surface-active)]" />
                  </div>
                  <div className="h-[9px] w-full animate-pulse bg-[var(--surface-hover)] dark:bg-[var(--surface-active)]" />
                  <div className="h-[9px] w-4/5 animate-pulse bg-[var(--surface-hover)] dark:bg-[var(--surface-active)]" />
                </div>
              ))}
            </div>
          ) : error && !data ? (
            <div
              data-testid="quota-top-error"
              className="friday-gba-card flex flex-col items-start gap-3 p-4 text-xs"
            >
              <p className="text-rose-600/90 dark:text-rose-400/90">{error}</p>
              <button
                type="button"
                data-testid="quota-top-retry-btn"
                disabled={isRefreshing}
                onClick={() => void refresh()}
                className="friday-gba-btn-secondary px-2.5 py-1 text-xs font-medium disabled:opacity-50"
              >
                重试
              </button>
            </div>
          ) : visibleItems.length === 0 ? (
            <div
              data-testid="quota-empty-state"
              data-node-offline={isActiveNodeOffline ? 'true' : 'false'}
              className="flex min-h-44 flex-col items-center justify-center gap-2 px-4 py-8 text-center text-xs text-muted-foreground"
            >
              <p>
                {isActiveNodeOffline ? '节点已离线' : '未检测到可用 Agent'}
              </p>
            </div>
          ) : (
            <div className="space-y-5">
              {activeItems.length > 0 && (
                <div className="space-y-3">
                  <h2
                    data-testid="quota-active-section-heading"
                    className="flex min-h-[36px] items-center text-[18px] font-semibold tracking-tight text-foreground"
                  >
                    已启用
                  </h2>
                  <div
                    data-testid="quota-board-grid"
                    data-card-count={activeItems.length}
                    className={gridClassName}
                  >
                    {activeItems.map((item) => (
                      <ProviderQuotaCard
                        key={`${item.provider}:${item.nodeId}`}
                        item={item}
                        nowMs={nowMs}
                        isRefreshing={isRefreshing}
                        onRetry={() => void refresh()}
                        showPlatformBadge={false}
                      />
                    ))}
                  </div>
                </div>
              )}

              {inactiveItems.length > 0 && (
                <div data-testid="quota-inactive-channels" className="space-y-1.5">
                  <button
                    type="button"
                    data-testid="quota-inactive-channels-toggle"
                    aria-expanded={inactiveExpanded}
                    onClick={() => setInactiveExpanded((prev) => !prev)}
                    className="friday-gba-card flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-xs text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                  >
                    <span className="shrink-0 font-medium text-foreground/85">
                      未启用通道 ({inactiveItems.length})
                    </span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                        inactiveExpanded ? 'rotate-180' : ''
                      }`}
                    />
                  </button>

                  {inactiveExpanded && (
                    <div
                      data-testid="quota-inactive-channels-list"
                      className="friday-gba-card divide-y divide-[var(--surface-hairline)] px-3.5"
                    >
                      {inactiveItems.map((item) => {
                        const itemKey = `${item.provider}-${item.nodeId}`;
                        const endpointHost = formatEndpointHost(item.endpoint);
                        return (
                          <section
                            key={`${item.provider}:${item.nodeId}`}
                            data-testid={`quota-provider-section-${itemKey}`}
                            data-provider={item.provider}
                            data-status={item.status}
                            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5 text-xs"
                          >
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-foreground">{item.displayName}</span>
                              {item.planLabel && (
                                <span className="rounded-md bg-[var(--surface-hover)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground dark:bg-[var(--surface-active)]">
                                  {item.planLabel}
                                </span>
                              )}
                            </div>
                            <div
                              data-testid={`quota-muted-state-${itemKey}`}
                              className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground"
                            >
                              <span>
                                {item.errorMessage?.trim()
                                  || (item.status === 'unsupported' ? '当前通道不支持额度查询' : '未检测到本地配置')}
                              </span>
                              {endpointHost && (
                                <span
                                  className="break-all font-mono text-[11px] text-muted-foreground/80"
                                  title={endpointHost}
                                >
                                  {endpointHost}
                                </span>
                              )}
                            </div>
                          </section>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

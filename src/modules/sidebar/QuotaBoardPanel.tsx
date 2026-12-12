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
  SUPPORTED_QUOTA_AGENTS,
  type QuotaBarTone,
} from '@/modules/sidebar/utils/quotaFormat';
import { formatPlatformBadge, isLocalNode, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import { PixelQuotaIcon } from '@/shared/ui';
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
  return 'text-emerald-600 dark:text-emerald-400';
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
  const resetSummary = countdown && resetClock
    ? `${countdown} · ${resetClock}`
    : countdown || resetClock;

  return (
    <div data-testid={`quota-window-${windowItem.id}`} className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
        <div className="flex items-baseline gap-2">
          <span className="font-medium text-foreground/90">{windowItem.label}</span>
          <span
            data-testid={`quota-window-pct-${windowItem.id}`}
            data-tone={tone}
            className={`font-semibold tabular-nums ${getPercentTextClass(tone)}`}
          >
            剩 {clampedPercent}%
          </span>
        </div>
        {resetSummary && (
          <span
            data-testid={`quota-window-reset-${windowItem.id}`}
            className="text-[11px] tabular-nums text-muted-foreground"
          >
            {resetSummary}
          </span>
        )}
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-active)]">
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
          <span className="rounded-md bg-[var(--surface-active)] px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground">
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
      className="flex h-full flex-col gap-4 rounded-xl bg-[var(--surface-bubble)] p-4"
    >
      {/* Card Header: Provider + Plan + Stale (+ optional Node Platform Badge when viewing multiple nodes) */}
      <div className="flex items-center justify-between gap-3 border-b border-[var(--surface-hairline)] pb-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-[15px] font-semibold tracking-tight text-foreground">
            {item.displayName}
          </h2>
          {item.planLabel && (
            <span className="rounded-md bg-[var(--surface-active)] px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground">
              {item.planLabel}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {item.stale && (
            <span
              data-testid={`quota-stale-badge-${itemKey}`}
              title="当前展示的是缓存数据"
              className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-600 dark:text-amber-400"
            >
              缓存
            </span>
          )}
          {showPlatformBadge && (
            <span
              data-testid={`quota-platform-badge-${itemKey}`}
              title={item.nodeName || platformBadge}
              className="shrink-0 rounded-md bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] font-medium uppercase leading-none text-muted-foreground"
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
                    <div className="space-y-2.5">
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
            className="shrink-0 rounded-lg bg-[var(--surface-chat)] px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-45"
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

  const activeNodeLabel = useMemo(() => {
    const matched = nodes.find((node) => normalizePeerId(node.id, selfPeerId) === normalizedActiveNodeId);
    return matched?.displayName?.trim() || (isRemoteNode(normalizedActiveNodeId, selfPeerId) ? normalizedActiveNodeId : '本机');
  }, [nodes, normalizedActiveNodeId, selfPeerId]);

  const updatedLabel = formatRelativeUpdatedAt(data?.queriedAt, nowMs);

  return (
    <div
      data-testid="quota-board-panel"
      className="flex h-full min-h-0 flex-col overflow-hidden bg-[var(--surface-chat)]"
    >
      {/* Single-row top toolbar aligned with TeamBoard / KanbanBoard */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2">
            <PixelQuotaIcon className="h-4 w-4 shrink-0 text-foreground/85" />
            <h1 className="text-sm font-semibold tracking-tight text-foreground">额度</h1>
          </div>

          <NodePillSwitcher
            selectedNodeId={normalizedActiveNodeId}
            onSelectNode={setActiveNodeId}
            ariaLabel="按节点筛选额度"
            testIdPrefix="quota-node-filter"
            containerTestId="quota-board-node-switcher"
          />
        </div>

        <div className="flex items-center gap-2.5">
          {updatedLabel && (
            <span
              data-testid="quota-updated-at"
              className="text-xs tabular-nums text-muted-foreground"
            >
              更新于 {updatedLabel}
            </span>
          )}
          <button
            type="button"
            data-testid="quota-refresh-btn"
            aria-label="刷新额度"
            title="刷新额度"
            disabled={isRefreshing}
            onClick={() => void refresh()}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--surface-bubble)] px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>
        </div>
      </header>

      {/* Responsive full-width quota grid */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto max-w-[1360px]">
          {isLoading && !data ? (
            <div
              data-testid="quota-loading-skeleton"
              className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3"
            >
              {[0, 1, 2].map((index) => (
                <div
                  key={index}
                  className="space-y-3 rounded-xl bg-[var(--surface-bubble)] p-4"
                >
                  <div className="flex items-center justify-between">
                    <div className="h-4 w-24 animate-pulse rounded bg-[var(--surface-active)]" />
                    <div className="h-4 w-10 animate-pulse rounded bg-[var(--surface-active)]" />
                  </div>
                  <div className="h-1.5 w-full animate-pulse rounded-full bg-[var(--surface-active)]" />
                  <div className="h-1.5 w-4/5 animate-pulse rounded-full bg-[var(--surface-active)]" />
                </div>
              ))}
            </div>
          ) : error && !data ? (
            <div
              data-testid="quota-top-error"
              className="flex flex-col items-start gap-3 rounded-xl bg-[var(--surface-bubble)] p-4 text-xs"
            >
              <p className="text-rose-600/90 dark:text-rose-400/90">{error}</p>
              <button
                type="button"
                data-testid="quota-top-retry-btn"
                disabled={isRefreshing}
                onClick={() => void refresh()}
                className="rounded-lg bg-[var(--surface-chat)] px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
              >
                重试
              </button>
            </div>
          ) : visibleItems.length === 0 ? (
            <div
              data-testid="quota-empty-state"
              data-node-offline={isActiveNodeOffline ? 'true' : 'false'}
              className="flex min-h-44 flex-col items-center justify-center gap-3 px-4 py-8 text-center text-xs text-muted-foreground"
            >
              <p>
                {isActiveNodeOffline
                  ? `当前节点（${activeNodeLabel}）已离线，暂无法拉取实时额度`
                  : sortedItems.length > 0 || nodeItems.length > 0
                    ? `当前节点（${activeNodeLabel}）暂未检测到已安装的 Coding Agent`
                    : '暂未检测到已安装的 Coding Agent'}
              </p>
              {!isActiveNodeOffline && (
                <div
                  data-testid="quota-supported-agents"
                  className="flex flex-wrap items-center justify-center gap-1.5 text-[11px]"
                >
                  <span className="text-muted-foreground/80">已支持：</span>
                  {SUPPORTED_QUOTA_AGENTS.map((agentName) => (
                    <span
                      key={agentName}
                      className="rounded-md bg-[var(--surface-bubble)] px-2 py-0.5 text-[11px] text-muted-foreground"
                    >
                      {agentName}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {activeItems.length > 0 && (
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
              )}

              {inactiveItems.length > 0 && (
                <div data-testid="quota-inactive-channels" className="space-y-1.5">
                  <button
                    type="button"
                    data-testid="quota-inactive-channels-toggle"
                    aria-expanded={inactiveExpanded}
                    onClick={() => setInactiveExpanded((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-3 rounded-xl bg-[var(--surface-bubble)] px-3.5 py-2.5 text-left text-xs text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="shrink-0 font-medium text-foreground/85">
                        未启用通道 ({inactiveItems.length})
                      </span>
                      <span className="truncate text-[11px] text-muted-foreground">
                        {inactiveItems.map((item) => item.displayName).join(' · ')}
                      </span>
                    </div>
                    <ChevronDown
                      className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                        inactiveExpanded ? 'rotate-180' : ''
                      }`}
                    />
                  </button>

                  {inactiveExpanded && (
                    <div
                      data-testid="quota-inactive-channels-list"
                      className="divide-y divide-[var(--surface-hairline)] rounded-xl bg-[var(--surface-bubble)] px-3.5"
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
                                <span className="rounded-md bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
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

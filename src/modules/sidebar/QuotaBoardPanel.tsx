import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';

import { isNodeOnline, useNodes } from '@/modules/nodes';
import QuotaCompactMetrics from '@/modules/sidebar/QuotaCompactMetrics';
import QuotaProviderCard from '@/modules/sidebar/QuotaProviderCard';
import { useQuotaSnapshot } from '@/modules/sidebar/hooks/useQuotaSnapshot';
import {
  formatRelativeUpdatedAt,
  getQuotaGridClassName,
  readQuotaPercentDisplayMode,
  shouldDisplayQuotaCard,
  sortQuotaItems,
  writeQuotaPercentDisplayMode,
  type QuotaPercentDisplayMode,
} from '@/modules/sidebar/utils/quotaFormat';
import { normalizePeerId } from '@/shared/nodeRouting';
import { availableProvidersCacheByNode } from '@/shared/providerProbesStore';
import type { ProviderQuotaSnapshot } from '@/shared/types';

export default function QuotaBoardPanel() {
  const { selfPeerId, nodes, activeNodeId } = useNodes();
  const nodeId = normalizePeerId(activeNodeId, selfPeerId);
  const node = nodes.find((candidate) => candidate.id === nodeId);
  const name = node?.displayName || node?.name || nodeId;
  const offline = !isNodeOnline(node);
  const {
    data,
    isLoading,
    isRefreshing,
    isBackgroundRefreshing,
    refreshingProviders,
    error,
    refresh,
    refreshProvider,
    commitProviderSnapshot,
    commitProviderAutoSwitch,
    reloadAfterChange,
  } = useQuotaSnapshot();
  // Persists whether quota progress bars show remaining headroom or consumed usage percentage.
  const [percentMode, setPercentMode] = useState<QuotaPercentDisplayMode>(readQuotaPercentDisplayMode);
  const handleSelectPercentMode = useCallback((nextMode: QuotaPercentDisplayMode) => {
    setPercentMode(nextMode);
    writeQuotaPercentDisplayMode(nextMode);
  }, []);
  const handleReloadAfterChange = useCallback(
    async (snapshot?: ProviderQuotaSnapshot) => {
      availableProvidersCacheByNode.delete(nodeId);
      return reloadAfterChange(snapshot);
    },
    [nodeId, reloadAfterChange],
  );
  // Refresh countdown labels without fetching accounts or their snapshots.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  const items = sortQuotaItems(data?.items ?? []);
  const activeItems = items.filter(shouldDisplayQuotaCard);
  const inactiveItems = items.filter((item) => !shouldDisplayQuotaCard(item));
  const updated = formatRelativeUpdatedAt(data?.queriedAt, nowMs);

  return (
    <div data-testid="quota-board-panel" className="friday-gba-page-enter flex h-full min-h-0 flex-col overflow-hidden bg-[var(--surface-chat)]">
      <header className="flex h-[66px] shrink-0 items-center gap-3 border-b border-[var(--surface-hairline)] px-[26px]">
        <h1 className="shrink-0 text-[18px] font-semibold">额度</h1>
        <span className="mr-auto truncate text-[13px] text-muted-foreground" data-testid="quota-machine">·　{name}</span>
        {Boolean(data?.stale && isBackgroundRefreshing && !offline && !error) && (
          <span data-testid="quota-stale-refreshing" className="shrink-0 text-xs text-muted-foreground">后台刷新中…</span>
        )}
        <div
          role="group"
          aria-label="额度百分比显示"
          data-testid="quota-percent-mode-toggle"
          className="inline-flex h-8 shrink-0 items-center rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-card)] p-0.5 text-xs"
        >
          <button
            type="button"
            data-testid="quota-percent-mode-remaining"
            aria-pressed={percentMode === 'remaining'}
            onClick={() => handleSelectPercentMode('remaining')}
            className={`h-full rounded-sm px-2 font-medium transition-colors ${
              percentMode === 'remaining'
                ? 'bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] text-primary dark:text-[var(--gba-blue)]'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            剩余
          </button>
          <button
            type="button"
            data-testid="quota-percent-mode-used"
            aria-pressed={percentMode === 'used'}
            onClick={() => handleSelectPercentMode('used')}
            className={`h-full rounded-sm px-2 font-medium transition-colors ${
              percentMode === 'used'
                ? 'bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] text-primary dark:text-[var(--gba-blue)]'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            已用
          </button>
        </div>
        {updated && <span className="shrink-0 text-xs text-muted-foreground"><span data-testid="quota-updated-at">{updated}</span>更新</span>}
        <button type="button" title="刷新额度" aria-label="刷新额度" data-testid="quota-refresh-btn"
          disabled={!selfPeerId || offline || isLoading || isRefreshing} onClick={() => void refresh()}
          className="friday-gba-btn-secondary inline-flex h-8 w-8 shrink-0 items-center justify-center disabled:opacity-50">
          <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        <main key={nodeId} className="mx-auto max-w-[1240px] px-4 py-6 text-sm lg:px-10 lg:py-9">
          {!selfPeerId || (!offline && !data && !error) ? (
            <p data-testid="quota-loading-skeleton" className="text-muted-foreground">正在读取额度…</p>
          ) : offline ? (
            <p data-testid="quota-empty-state" data-node-offline="true" className="text-muted-foreground">{name} 已离线</p>
          ) : (
            <>
              {error && <div role="alert" data-testid="quota-top-error" className="mb-4 flex items-center gap-3 text-rose-600 dark:text-rose-400">
                {error}
                <button type="button" data-testid="quota-top-retry-btn" disabled={isRefreshing} onClick={() => void refresh()}
                  className="friday-gba-btn-secondary px-3 py-1 text-xs">重试</button>
              </div>}
              {!items.length && !error && <p data-testid="quota-empty-state" className="text-muted-foreground">未检测到可用 Agent</p>}
              {activeItems.length > 0 && (
                <div data-testid="quota-board-grid" className={getQuotaGridClassName()}>
                  {activeItems.map((item) => {
                    const isCardRefreshing = Boolean(isRefreshing || refreshingProviders[item.provider]);
                    const itemKey = `${item.provider}-${item.nodeId}`;
                    return (
                      <QuotaProviderCard
                        key={item.provider}
                        item={item}
                        machine={name}
                        percentMode={percentMode}
                        unavailable={Boolean(error || isCardRefreshing)}
                        isProviderRefreshing={isCardRefreshing}
                        onRefresh={handleReloadAfterChange}
                        onRefreshProvider={refreshProvider}
                        onCommitSnapshot={commitProviderSnapshot}
                        onCommitAutoSwitch={commitProviderAutoSwitch}
                        nowMs={nowMs}
                      >
                        <QuotaCompactMetrics
                          provider={item.provider}
                          status={item.status}
                          groups={item.groups}
                          balances={item.balances}
                          errorMessage={item.errorMessage}
                          nowMs={nowMs}
                          percentMode={percentMode}
                          mutedTestId={`quota-muted-state-${itemKey}`}
                          errorTestId={`quota-error-state-${itemKey}`}
                          retryTestId={`quota-retry-btn-${itemKey}`}
                          isRefreshing={isCardRefreshing}
                          onRetry={() => void refreshProvider(item.provider)}
                        />
                      </QuotaProviderCard>
                    );
                  })}
                </div>
              )}
              {inactiveItems.length > 0 && (
                <details className="mt-6 text-muted-foreground" data-testid="quota-inactive-channels">
                  <summary data-testid="quota-inactive-channels-toggle" className="cursor-pointer py-2 text-[13px]">
                    未安装 ({inactiveItems.length})
                  </summary>
                  <div data-testid="quota-inactive-channels-list" className="divide-y divide-[var(--surface-hairline)]">
                    {inactiveItems.map((item) => (
                      <div key={item.provider} className="flex flex-wrap items-center gap-3 py-3 text-xs"
                        data-testid={`quota-provider-section-${item.provider}-${nodeId}`}>
                        <QuotaProviderCard
                          item={item}
                          machine={name}
                          unavailable={Boolean(error || isRefreshing || refreshingProviders[item.provider])}
                          isProviderRefreshing={Boolean(isRefreshing || refreshingProviders[item.provider])}
                          onRefresh={handleReloadAfterChange}
                          onRefreshProvider={refreshProvider}
                          onCommitSnapshot={commitProviderSnapshot}
                          nowMs={nowMs}
                          compact
                        />
                        <span data-testid={`quota-muted-state-${item.provider}-${nodeId}`}>未安装</span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

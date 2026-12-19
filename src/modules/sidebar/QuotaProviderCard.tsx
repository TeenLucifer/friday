import { Ellipsis, Plus, RefreshCw, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import {
  isQuotaPoolProvider,
  type QuotaAccountSummary,
  type QuotaOfficialLoginFlowSnapshot,
  type QuotaProviderId,
  type QuotaRefreshAccountResponse,
} from '@shared/quota-contract';
import QuotaAccountDialog, { OfficialAccountGuide } from '@/modules/sidebar/QuotaAccountDialog';
import QuotaCompactMetrics from '@/modules/sidebar/QuotaCompactMetrics';
import { resolveQuotaErrorMessage, useQuotaChange } from '@/modules/sidebar/hooks/useQuotaChange';
import {
  formatEndpointHost,
  formatRelativeUpdatedAt,
} from '@/modules/sidebar/utils/quotaFormat';
import {
  closeOfficialAuthPopup,
  isOfficialLoginSessionBlocked,
  preopenOfficialAuthWindow,
} from '@/modules/sidebar/utils/quotaOfficialLogin';
import { api, ApiRequestError, readApiJson } from '@/shared/api';
import type { ProviderQuotaSnapshot } from '@/shared/types';
import { AppContextMenu, LLMProviderLogo, useContextMenu } from '@/shared/ui';

const AUTO_REOPEN_POLL_INTERVAL_MS = 4_000;
const AGY_STANDBY_REFRESH_TOOLTIP = '切到这个号后才能查最新额度';

type CardProps = {
  item: ProviderQuotaSnapshot;
  machine: string;
  nowMs: number;
  onRefresh: (snapshot?: ProviderQuotaSnapshot) => Promise<unknown>;
  onRefreshProvider?: (provider: QuotaProviderId, options?: { silent?: boolean }) => Promise<unknown>;
  onCommitSnapshot?: (snapshot: ProviderQuotaSnapshot) => boolean;
  children?: ReactNode;
  compact?: boolean;
  unavailable?: boolean;
  isProviderRefreshing?: boolean;
};

function Kind({ api: isApi }: { api: boolean }) {
  return (
    <span className={`shrink-0 rounded-sm px-1.5 py-0.5 text-[11px] font-semibold leading-none ${isApi
      ? 'bg-amber-500/15 text-[var(--gba-gold-text)] dark:text-amber-300'
      : 'bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] text-primary dark:text-[var(--gba-blue)]'}`}>{isApi ? 'API' : '官方'}</span>
  );
}

const button = 'friday-gba-btn-secondary inline-flex h-[28px] shrink-0 items-center justify-center gap-1 px-2.5 text-xs disabled:opacity-50';

export default function QuotaProviderCard({
  item,
  machine,
  children,
  compact,
  onRefresh,
  onRefreshProvider,
  onCommitSnapshot,
  nowMs,
  unavailable,
  isProviderRefreshing = false,
}: CardProps) {
  const key = `${item.provider}-${item.nodeId}`;
  const title = item.provider === 'claude' ? 'Claude Code' : item.displayName;
  const provider = isQuotaPoolProvider(item.provider) ? item.provider : null;
  const pool = provider && item.installed && item.supportsAccountPool ? item.accountPool : null;
  const accounts = pool?.accounts.filter((account) => account.provider === provider) ?? [];
  const active = accounts.find((account) => account.id === pool?.activeAccountId);
  const standby = accounts.filter((account) => account !== active && !account.isActive);
  const login = pool?.currentUnmanaged;
  const current = active ?? login;
  const sessions = pool?.sessions;
  const host = formatEndpointHost(current?.baseUrl || item.endpoint);
  const planTag = current?.kind !== 'api' ? (current?.planLabel || item.planLabel || null) : null;
  const detail = current?.kind === 'api'
    ? [host, current.model]
    : [current?.workspaceName || current?.accountEmailMasked || host];
  const label = active?.label || login?.suggestedLabel || (pool ? '未设置默认账号' : item.planLabel || (host ? 'API' : '当前配置'));
  const secondary = detail.filter((v) => v && v !== label && v !== planTag);

  const { open, editor, close, submit, saving, error, notice, notify, dismiss } = useQuotaChange(item, onRefresh);
  const [guide, setGuide] = useState<{ popup: Window | null } | null>(null);
  const [refreshingAccounts, setRefreshingAccounts] = useState<Partial<Record<string, boolean>>>({});
  const mountedRef = useRef(true);
  const pendingPopupRef = useRef<Window | null>(null);
  const accountRefreshControllersRef = useRef(new Map<string, AbortController>());
  const onRefreshProviderRef = useRef(onRefreshProvider);

  useLayoutEffect(() => {
    onRefreshProviderRef.current = onRefreshProvider;
  });

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const popup = pendingPopupRef.current;
      pendingPopupRef.current = null;
      closeOfficialAuthPopup(popup);
    };
  }, []);

  useLayoutEffect(() => {
    const controllers = accountRefreshControllersRef.current;
    return () => {
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
    };
  }, [item.nodeId]);

  const shouldPollAutoReopen = Boolean(
    provider
    && !compact
    && sessions?.pendingSwitchBanner
    && sessions.staleCount > 0
    && (sessions.busyCount > 0 || sessions.draftCount > 0 || Boolean(sessions.autoReopenActive)),
  );

  useEffect(() => {
    if (!shouldPollAutoReopen || !provider || typeof window === 'undefined') {
      return undefined;
    }
    const id = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void onRefreshProviderRef.current?.(provider, { silent: true });
    }, AUTO_REOPEN_POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(id);
    };
  }, [provider, shouldPollAutoReopen]);

  const menu = useContextMenu<string>();
  const target = accounts.find((account) => account.id === menu.state?.data);
  const previous = standby.find((a) => a.id === (notice?.rollback || sessions?.previousAccountId));
  const guideUnavailable = Boolean(unavailable || item.stale);

  function openOfficialLogin() {
    if (!pool || !provider) return;
    const canStartNow = Boolean(item.nodeId && !guideUnavailable && !isOfficialLoginSessionBlocked(pool));
    const popup = canStartNow ? preopenOfficialAuthWindow() : null;
    pendingPopupRef.current = popup;
    setGuide({ popup });
  }

  function closeOfficialLogin() {
    pendingPopupRef.current = null;
    setGuide(null);
  }

  function handleOfficialLoginCompleted(flow: QuotaOfficialLoginFlowSnapshot) {
    pendingPopupRef.current = null;
    setGuide(null);
    const addedLabel = flow.account?.label?.trim();
    const targetRevision = flow.revision ?? flow.snapshot?.accountPool?.revision ?? -1;
    const reopened = flow.autoReopen?.summary.reopened ?? 0;
    const staleCount = flow.snapshot?.accountPool?.sessions?.staleCount ?? 0;
    const baseText = addedLabel ? `已添加并切换至「${addedLabel}」` : '已添加并切换官方账号';
    const fullText = staleCount === 0 && reopened > 0
      ? `${baseText}，已自动重开 ${reopened} 位空闲员工`
      : baseText;
    notify(fullText, targetRevision);
    if (flow.snapshot && flow.snapshot.nodeId === item.nodeId) {
      if (!flow.snapshot.stale && onCommitSnapshot?.(flow.snapshot)) {
        return;
      }
      void onRefresh(flow.snapshot);
    } else if (provider) {
      void (onRefreshProvider ? onRefreshProvider(provider) : onRefresh());
    }
  }

  async function handleStandbyRefresh(account: QuotaAccountSummary) {
    if (!provider || !pool || !item.nodeId) return;
    if (provider === 'agy' && account.kind === 'official') return;
    if (accountRefreshControllersRef.current.has(account.id)) return;

    const controller = new AbortController();
    accountRefreshControllersRef.current.set(account.id, controller);
    setRefreshingAccounts((prev) => ({ ...prev, [account.id]: true }));
    const clearAccountRefreshing = () => {
      if (accountRefreshControllersRef.current.get(account.id) === controller) {
        accountRefreshControllersRef.current.delete(account.id);
      }
      if (mountedRef.current) {
        setRefreshingAccounts((prev) => {
          if (!prev[account.id]) return prev;
          const next = { ...prev };
          delete next[account.id];
          return next;
        });
      }
    };
    controller.signal.addEventListener('abort', clearAccountRefreshing, { once: true });
    try {
      const response = await api.quota.refreshAccount(
        item.nodeId,
        account.id,
        { provider, expectedRevision: pool.revision },
        controller.signal,
      );
      const result = await readApiJson<QuotaRefreshAccountResponse>(response);
      if (controller.signal.aborted) return;
      if (
        result.ok !== true
        || result.nodeId !== item.nodeId
        || result.provider !== provider
        || result.accountId !== account.id
        || !result.snapshot
        || result.snapshot.nodeId !== item.nodeId
        || result.snapshot.provider !== provider
      ) {
        throw new Error('刷新备用账号响应异常');
      }
      if (!onCommitSnapshot?.(result.snapshot)) {
        await onRefresh(result.snapshot);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const code = err instanceof ApiRequestError ? err.code : undefined;
      const message = resolveQuotaErrorMessage(err, '刷新备用账号额度失败，请稍后重试');
      notify(message, -1);
      if (code === 'QUOTA_REVISION_CONFLICT' || code === 'QUOTA_ACCOUNT_NOT_FOUND' || code === 'NODE_TARGET_MISMATCH') {
        void (onRefreshProvider ? onRefreshProvider(provider) : onRefresh());
      }
    } finally {
      controller.signal.removeEventListener('abort', clearAccountRefreshing);
      clearAccountRefreshing();
    }
  }

  const controls = pool && provider && (
    <>
      <button type="button" className={button} disabled={saving} aria-haspopup="menu"
        data-testid={`quota-add-${key}`} onClick={(event) => menu.open(event, '')}>
        <Plus className="h-3.5 w-3.5" />添加
      </button>
      <AppContextMenu anchor={menu.state?.anchor ?? null} onClose={menu.close} ariaLabel={`${title} 账号操作`}
        items={target ? [
          { id: 'edit', label: '编辑', onSelect: () => open('edit', target) },
          { id: 'remove', label: '移除副本', danger: true, onSelect: () => open('remove', target) },
        ] : [
          { id: 'official', label: '添加官方号', onSelect: openOfficialLogin },
          { id: 'add', label: '添加 API', onSelect: () => open('add') },
        ]} />
      {guide && (
        <OfficialAccountGuide
          title={title}
          provider={provider}
          machine={machine}
          nodeId={item.nodeId}
          pool={pool}
          unavailable={guideUnavailable}
          initialPopup={guide.popup}
          onClose={closeOfficialLogin}
          onRefresh={() => { closeOfficialLogin(); void onRefresh(); }}
          onLoginCompleted={handleOfficialLoginCompleted}
        />
      )}
      {editor && editor.revision === pool.revision && (
        <QuotaAccountDialog action={editor.action} account={editor.account} title={title} machine={machine}
          provider={provider} pool={pool} saving={saving} error={error} onClose={close} onSubmit={submit} />
      )}
    </>
  );

  const more = (account: QuotaAccountSummary) => (
    <button type="button" className="shrink-0 p-0.5 text-muted-foreground hover:text-foreground"
      aria-haspopup="menu" aria-label={`${account.label} 更多操作`} disabled={saving}
      onClick={(event) => menu.open(event, account.id)}>
      <Ellipsis className="h-4 w-4" />
    </button>
  );

  if (compact) return <><strong className="text-foreground">{title}</strong>{controls}</>;

  const activeUpdatedText = formatRelativeUpdatedAt(item.fetchedAt, nowMs);
  const isApiActive = current?.kind === 'api';
  const showPendingBanner = Boolean(sessions?.pendingSwitchBanner && sessions.staleCount > 0);
  const pendingStatusParts: string[] = [];
  if (sessions && sessions.busyCount > 0) pendingStatusParts.push(`${sessions.busyCount} 位忙中`);
  if (sessions && sessions.draftCount > 0) pendingStatusParts.push(`${sessions.draftCount} 位有草稿`);
  const hasWaitingSessions = Boolean(sessions && (sessions.busyCount > 0 || sessions.draftCount > 0));
  const pendingBannerSummary = [
    `已切到 ${label}`,
    hasWaitingSessions ? `${pendingStatusParts.join(' · ')}（空闲后自动重开）` : null,
    sessions && sessions.idleReopenableCount > 0
      ? (!hasWaitingSessions && sessions.autoReopenActive
        ? `${sessions.idleReopenableCount} 位空闲（即将自动重开）`
        : `${sessions.idleReopenableCount} 位空闲`)
      : null,
    sessions && sessions.nonResumableCount > 0 ? `${sessions.nonResumableCount} 位无法重开，保留原绑定` : null,
  ].filter(Boolean).join(' · ');

  return (
    <section data-testid={`quota-provider-section-${key}`} data-provider={item.provider} data-status={item.status}
      className="friday-gba-card flex min-w-0 flex-col gap-3.5 p-[16px]">
      <div className="flex min-h-[28px] flex-wrap items-center gap-2">
        <LLMProviderLogo provider={item.provider} className="h-5 w-5 shrink-0" />
        <h2 className="mr-auto text-[16px] font-semibold tracking-tight">{title}</h2>
        {item.stale && <span data-testid={`quota-stale-badge-${key}`} className="text-xs text-[var(--gba-gold-text)]">缓存</span>}
        {controls}
      </div>

      <div
        className={`space-y-3 rounded-sm border-l-[3px] px-3 py-2.5 ${
          isApiActive
            ? 'border-amber-500 bg-amber-500/[0.06]'
            : 'border-primary bg-primary/[0.07]'
        }`}
      >
        <div className="space-y-1">
          <div className="flex min-w-0 items-center gap-2">
            {current && <Kind api={isApiActive} />}
            <span className="min-w-0 truncate text-[13px] font-semibold" title={label}>{label}</span>
            {planTag && planTag !== label && (
              <span className="shrink-0 text-[11px] text-muted-foreground">{planTag}</span>
            )}
            <span className="mr-auto" />
            {active && (
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                <span className="h-1.5 w-1.5 rounded-full bg-current" />使用中
              </span>
            )}
            {active && more(active)}
          </div>
          {secondary.length > 0 && (
            <div className="truncate text-[11px] text-muted-foreground">
              {secondary.map((v, i) => <span key={i}>{i > 0 && ' · '}<span title={v || ''}>{v}</span></span>)}
            </div>
          )}
        </div>

        {children}

        <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px] text-muted-foreground">
          <span className="truncate">{activeUpdatedText || ''}</span>
          <button
            type="button"
            data-testid={`quota-active-refresh-${key}`}
            title="刷新当前账号额度"
            aria-label={`刷新 ${title} 当前账号额度`}
            disabled={isProviderRefreshing || saving}
            onClick={() => void (onRefreshProvider ? onRefreshProvider(item.provider) : onRefresh())}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isProviderRefreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {showPendingBanner && sessions && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-sm border border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--surface-hover)_70%,transparent)] px-2.5 py-2 text-xs text-muted-foreground"
          data-testid={`quota-pending-${key}`}
        >
          <span className="min-w-0 flex-1 break-words leading-5">{pendingBannerSummary}</span>
          {sessions.idleReopenableCount > 0 && (
            <button
              type="button"
              className="friday-gba-btn-secondary shrink-0 px-2.5 py-1 text-[11px] disabled:opacity-50"
              disabled={saving}
              onClick={() => open('reopen')}
            >
              立即重开
            </button>
          )}
        </div>
      )}

      {notice && (
        <div role="status" className="flex items-start justify-between gap-2 text-xs leading-5 text-muted-foreground">
          <span className="min-w-0 break-words">{notice.text}</span>
          <button type="button" aria-label="关闭提示" onClick={dismiss}><X className="h-4 w-4" /></button>
        </div>
      )}

      {previous && (notice?.rollback || sessions?.nonResumableCount) ? (
        <button type="button" className="self-start text-xs font-medium text-primary" disabled={saving}
          onClick={() => open('activate', previous)}>切回 {previous.label}</button>
      ) : null}

      {pool && standby.length > 0 && (
        <ul className="space-y-2.5" data-testid={`quota-standby-list-${key}`}>
          {standby.map((account) => {
            const isAgyOfficialStandby = provider === 'agy' && account.kind === 'official';
            const isAccountRefreshing = Boolean(refreshingAccounts[account.id]);
            const cached = account.cachedQuota;
            const capturedText = formatRelativeUpdatedAt(cached?.capturedAt, nowMs);
            const standbyHost = account.kind === 'api' ? formatEndpointHost(account.baseUrl) : null;
            const standbyDetail = [standbyHost, account.model].filter((v) => v && v !== account.label);
            const emptyHint = isAgyOfficialStandby
              ? '切到这个号后才能查额度'
              : '点击右侧刷新查询额度';
            const refreshTooltip = isAgyOfficialStandby
              ? AGY_STANDBY_REFRESH_TOOLTIP
              : `刷新 ${account.label} 额度`;

            return (
              <li
                key={account.id}
                data-testid={`quota-standby-item-${account.id}`}
                className="space-y-2.5 rounded-sm border border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--surface-hover)_35%,transparent)] px-3 py-2.5"
              >
                <div className="space-y-0.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <Kind api={account.kind === 'api'} />
                    <span className="mr-auto min-w-0 truncate text-[13px] font-semibold" title={account.label}>
                      {account.label}
                    </span>
                    <button
                      type="button"
                      className={button}
                      disabled={saving}
                      onClick={() => open('activate', account)}
                    >
                      切换
                    </button>
                    {more(account)}
                  </div>
                  {standbyDetail.length > 0 && (
                    <div className="truncate text-[11px] text-muted-foreground">
                      {standbyDetail.join(' · ')}
                    </div>
                  )}
                </div>

                {cached ? (
                  <QuotaCompactMetrics
                    provider={item.provider}
                    status={cached.status}
                    groups={cached.groups}
                    balances={cached.balances}
                    errorMessage={cached.errorMessage}
                    nowMs={nowMs}
                    testIdPrefix={`quota-standby-${account.id}`}
                    emptyHint={emptyHint}
                  />
                ) : (
                  <p className="text-[11px] text-muted-foreground">{emptyHint}</p>
                )}

                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="truncate" data-testid={`quota-standby-time-${account.id}`}>
                    {capturedText ? `${capturedText} 快照` : ''}
                  </span>
                  <button
                    type="button"
                    data-testid={`quota-standby-refresh-${account.id}`}
                    title={refreshTooltip}
                    aria-label={refreshTooltip}
                    disabled={isAgyOfficialStandby || isAccountRefreshing || saving}
                    onClick={() => void handleStandbyRefresh(account)}
                    className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors ${
                      isAgyOfficialStandby
                        ? 'cursor-not-allowed opacity-35'
                        : 'hover:bg-[var(--surface-hover)] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45'
                    }`}
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${isAccountRefreshing ? 'animate-spin' : ''}`} />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

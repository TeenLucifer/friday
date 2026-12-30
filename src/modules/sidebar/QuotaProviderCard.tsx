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
  type QuotaPercentDisplayMode,
} from '@/modules/sidebar/utils/quotaFormat';
import {
  canRefreshStandbyAccount,
  closeOfficialAuthPopup,
  getQuotaAccountStorageKind,
  getQuotaAutoSwitchOnLimit,
  getQuotaIsolationMode,
  getQuotaSkippedSessions,
  hasIsolatedOfficialLogin,
  isOfficialLoginSessionBlocked,
  patchQuotaSettings,
  preopenOfficialAuthWindow,
  type QuotaSkippedSessionItem,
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
  percentMode?: QuotaPercentDisplayMode;
  onRefresh: (snapshot?: ProviderQuotaSnapshot) => Promise<unknown>;
  onRefreshProvider?: (provider: QuotaProviderId, options?: { silent?: boolean }) => Promise<unknown>;
  onCommitSnapshot?: (snapshot: ProviderQuotaSnapshot) => boolean;
  onCommitAutoSwitch?: (provider: QuotaProviderId, autoSwitchOnLimit: boolean, revision?: number) => boolean;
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
  percentMode = 'remaining',
  onRefresh,
  onRefreshProvider,
  onCommitSnapshot,
  onCommitAutoSwitch,
  nowMs,
  unavailable,
  isProviderRefreshing = false,
}: CardProps) {
  const key = `${item.provider}-${item.nodeId}`;
  const title = item.provider === 'claude' ? 'Claude Code' : item.displayName;
  const provider = isQuotaPoolProvider(item.provider) ? item.provider : null;
  const pool = provider && item.installed && item.supportsAccountPool ? item.accountPool : null;
  const isolationMode = getQuotaIsolationMode(item);
  const autoSwitchOnLimit = getQuotaAutoSwitchOnLimit(item);
  const isolatedOfficialLogin = hasIsolatedOfficialLogin(pool) || isolationMode === 'directory';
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
  const needsSetup = item.installed && item.status === 'unconfigured' && !current && accounts.length === 0;
  const label = active?.label || login?.suggestedLabel || (pool ? '未设置默认账号' : item.planLabel || (host ? 'API' : '当前配置'));
  const longPlan = Boolean(planTag && (planTag.length > 10 || planTag.includes('_')));
  const secondary = detail.filter((v) => v && v !== label && v !== planTag);
  if (longPlan && planTag && planTag !== label) secondary.push(planTag.replace(/_/g, ' '));

  const { open, editor, close, submit, saving, error, notice, rememberedSkipped, notify, dismiss } = useQuotaChange(item, onRefresh);
  const [guide, setGuide] = useState<{ popup: Window | null; renew?: { id?: string; label: string } } | null>(null);
  const firstQuotaRequests = useRef(new Set<string>());
  const [refreshingAccounts, setRefreshingAccounts] = useState<Partial<Record<string, boolean>>>({});
  // Tracks an in-flight PATCH /api/quota/settings request for this card to avoid duplicate toggles.
  const [togglingAutoSwitch, setTogglingAutoSwitch] = useState(false);
  const mountedRef = useRef(true);
  const pendingPopupRef = useRef<Window | null>(null);
  const accountRefreshControllersRef = useRef(new Map<string, AbortController>());
  const autoSwitchControllerRef = useRef<AbortController | null>(null);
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
      autoSwitchControllerRef.current?.abort();
      autoSwitchControllerRef.current = null;
    };
  }, [item.nodeId]);

  const backendSkippedSessions = getQuotaSkippedSessions(sessions);
  const backendSkippedKeys = new Set(backendSkippedSessions.map((entry) => entry.ptyKey));
  const mergedSkippedSessions: QuotaSkippedSessionItem[] = [];
  const seenSkippedKeys = new Set<string>();
  for (const list of [backendSkippedSessions, rememberedSkipped]) {
    for (const entry of list) {
      if (seenSkippedKeys.has(entry.ptyKey)) continue;
      seenSkippedKeys.add(entry.ptyKey);
      mergedSkippedSessions.push(entry);
    }
  }
  const liveSessionByKey = new Map((sessions?.sessions ?? []).map((s) => [s.ptyKey, s]));
  const resolvedSkippedSessions = mergedSkippedSessions
    .map((entry, idx) => {
      const live = liveSessionByKey.get(entry.ptyKey) ?? null;
      if (live && !live.needsReopen) {
        return null;
      }
      if (!live && !backendSkippedKeys.has(entry.ptyKey)) {
        return null;
      }
      const displayName = live?.agentName || entry.agentName || `会话 ${idx + 1}`;
      const isShared = entry.reason === 'shared_session' || (live?.blockedReason as string | null) === 'shared_session';
      if (isShared) {
        return {
          ...entry,
          displayName,
          state: 'shared_session' as const,
        };
      }
      if (live) {
        if (live.busy) {
          return {
            ...entry,
            displayName,
            state: 'busy' as const,
          };
        }
        if (live.hasDraft) {
          return {
            ...entry,
            displayName,
            state: 'draft' as const,
          };
        }
        if (live.canReopenNow && !live.blockedReason && Boolean(live.sessionId) && entry.canReopenWhenIdle) {
          return {
            ...entry,
            displayName,
            state: 'idle_ready' as const,
          };
        }
        // Session turned idle but is blocked or not resumable -> do not misclassify as busy or spin silent polling.
        return null;
      }
      if (entry.reason === 'draft') {
        return {
          ...entry,
          displayName,
          state: 'draft' as const,
        };
      }
      return {
        ...entry,
        displayName,
        state: 'busy' as const,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const hasWaitingSkippedSessions = resolvedSkippedSessions.some(
    (entry) => entry.canReopenWhenIdle && (entry.state === 'busy' || entry.state === 'draft'),
  );

  const shouldPollAutoReopen = Boolean(
    provider
    && !compact
    && (
      (sessions?.pendingSwitchBanner
        && sessions.staleCount > 0
        && (sessions.busyCount > 0 || sessions.draftCount > 0 || Boolean(sessions.autoReopenActive)))
      || hasWaitingSkippedSessions
    ),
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
  const guideUnavailable = !isolatedOfficialLogin && Boolean(unavailable || item.stale);

  function isStandbyRefreshBlocked(account: QuotaAccountSummary): boolean {
    return !canRefreshStandbyAccount(account, provider, item);
  }

  async function handleToggleAutoSwitch() {
    if (!provider || !pool || !item.nodeId || togglingAutoSwitch || saving) return;
    const nextValue = !autoSwitchOnLimit;
    autoSwitchControllerRef.current?.abort();
    const controller = new AbortController();
    autoSwitchControllerRef.current = controller;
    setTogglingAutoSwitch(true);
    try {
      const result = await patchQuotaSettings(
        item.nodeId,
        { provider, autoSwitchOnLimit: nextValue },
        controller.signal,
      );
      if (controller.signal.aborted || !mountedRef.current) return;
      if (result.snapshot && result.snapshot.nodeId === item.nodeId) {
        if (!onCommitSnapshot?.(result.snapshot)) {
          await onRefresh(result.snapshot);
        }
      } else if (!onCommitAutoSwitch?.(provider, result.autoSwitchOnLimit, result.revision)) {
        await onRefresh();
      }
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current) return;
      notify(resolveQuotaErrorMessage(err, '更新撞限自动切号设置失败，请稍后重试'), -1);
    } finally {
      if (autoSwitchControllerRef.current === controller) {
        autoSwitchControllerRef.current = null;
      }
      if (mountedRef.current) {
        setTogglingAutoSwitch(false);
      }
    }
  }

  function reopenSkippedSession(ptyKey: string) {
    if (!pool || !provider || saving) return;
    void submit({
      action: 'reopen',
      provider,
      expectedRevision: pool.revision,
      ptyKeys: [ptyKey],
    });
  }

  function activateAccount(account: QuotaAccountSummary) {
    if (!pool || !provider || saving) return;
    if (pool.sessions.liveTotal > 0 || pool.sessions.sessions.length > 0) {
      open('activate', account);
      return;
    }
    const idempotencyKey = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    void submit({ action: 'activate', provider, id: account.id, expectedRevision: pool.revision, idempotencyKey });
  }

  function openOfficialLogin(renew?: { id?: string; label: string }) {
    if (!pool || !provider) return;
    const canStartNow = Boolean(
      item.nodeId
      && !guideUnavailable
      && (isolatedOfficialLogin || !isOfficialLoginSessionBlocked(pool)),
    );
    const popup = canStartNow ? preopenOfficialAuthWindow() : null;
    pendingPopupRef.current = popup;
    setGuide({ popup, renew });
  }

  function closeOfficialLogin() {
    pendingPopupRef.current = null;
    setGuide(null);
  }

  function handleOfficialLoginCompleted(flow: QuotaOfficialLoginFlowSnapshot) {
    pendingPopupRef.current = null;
    const renewed = guide?.renew;
    setGuide(null);
    const addedLabel = flow.account?.label?.trim();
    const targetRevision = flow.revision ?? flow.snapshot?.accountPool?.revision ?? -1;
    const reopened = flow.autoReopen?.summary.reopened ?? 0;
    const staleCount = flow.snapshot?.accountPool?.sessions?.staleCount ?? 0;

    let noticeText: string;
    if (renewed) {
      noticeText = renewed.id && flow.account?.id && flow.account.id !== renewed.id
        ? '登录的是另一个账号，已单独保存。原账号仍需重新登录。'
        : `已重新登录「${addedLabel || renewed.label}」`;
    } else if (isolatedOfficialLogin) {
      if (flow.account?.isActive) {
        noticeText = !current
          ? `已添加并启用「${addedLabel || '官方账号'}」`
          : '当前账号已重新授权';
      } else {
        noticeText = `已保存「${addedLabel || '官方账号'}」，${active ? '当前账号保持不变。' : '点击「使用」即可启用。'}`;
      }
    } else {
      const baseText = addedLabel ? `已添加并切换至「${addedLabel}」` : '已添加并切换官方账号';
      noticeText = staleCount === 0 && reopened > 0
        ? `${baseText}，已自动重开 ${reopened} 位空闲员工`
        : baseText;
    }

    notify(noticeText, targetRevision);
    if (flow.snapshot && flow.snapshot.nodeId === item.nodeId) {
      const canCommitStaleStandby = Boolean(isolatedOfficialLogin && flow.account && !flow.account.isActive);
      if ((!flow.snapshot.stale || canCommitStaleStandby) && onCommitSnapshot?.(flow.snapshot)) {
        return;
      }
      void onRefresh(flow.snapshot);
    } else if (provider) {
      void (onRefreshProvider ? onRefreshProvider(provider) : onRefresh());
    }
  }

  async function handleStandbyRefresh(account: QuotaAccountSummary) {
    if (!provider || !pool || !item.nodeId) return;
    if (isStandbyRefreshBlocked(account)) return;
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

  // Query each newly added/renewed refreshable standby account once without touching the active account.
  useEffect(() => {
    if (!pool || !provider || !item.nodeId || saving || isProviderRefreshing
      || compact || accountRefreshControllersRef.current.size) return;
    for (const account of standby) {
      if (account.cachedQuota) continue;
      if (!canRefreshStandbyAccount(account, provider, item)) continue;
      const reqKey = [item.nodeId, provider, account.id, account.updatedAt].join('/');
      if (firstQuotaRequests.current.has(reqKey)) continue;
      firstQuotaRequests.current.add(reqKey);
      void handleStandbyRefresh(account);
      break;
    }
  });

  const controls = pool && provider && (
    <>
      <button type="button" className={button} disabled={saving} aria-haspopup="menu"
        data-testid={`quota-add-${key}`} onClick={(event) => menu.open(event, '')}>
        <Plus className="h-3.5 w-3.5" />添加
      </button>
      <AppContextMenu anchor={menu.state?.anchor ?? null} onClose={menu.close} ariaLabel={`${title} 账号操作`}
        items={target ? [
          { id: 'edit', label: '编辑', onSelect: () => open('edit', target) },
          { id: 'remove', label: '移除账号', danger: true, onSelect: () => open('remove', target) },
        ] : [
          { id: 'official', label: '添加官方号', onSelect: () => openOfficialLogin() },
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
          renewLabel={guide.renew?.label}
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
  const activeExpired = Boolean(pool && current?.kind === 'official' && item.status === 'auth_expired');
  function expiredRow(name: string, id?: string) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2" data-testid={`quota-expired-${id || key}`}>
        <span className="text-xs font-medium text-rose-700 dark:text-rose-300">登录态已过期</span>
        <button
          type="button"
          className={button}
          disabled={saving || Boolean(guide)}
          title={`重新登录 ${name}`}
          onClick={() => openOfficialLogin({ id, label: name })}
        >
          重新登录
        </button>
      </div>
    );
  }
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
      className="friday-gba-card flex min-w-0 flex-col gap-3.5 p-3 lg:p-4">
      <div className="flex min-h-[28px] flex-wrap items-center gap-1 lg:gap-2">
        <LLMProviderLogo provider={item.provider} className="h-5 w-5 shrink-0" />
        <h2 className="text-sm font-semibold tracking-tight lg:text-[16px]">{title}</h2>
        <span className="mr-auto" />
        {isProviderRefreshing ? (
          <span aria-live="polite" data-testid={`quota-refreshing-badge-${key}`} className="text-xs text-muted-foreground">
            更新额度中…
          </span>
        ) : item.stale && !item.source?.endsWith('-pending') && (
          <span data-testid={`quota-stale-badge-${key}`} className="text-xs text-[var(--gba-gold-text)]">缓存</span>
        )}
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
            <span className="min-w-0 truncate text-[13px] font-semibold" title={needsSetup ? undefined : label}>
              {needsSetup ? (pool ? '尚未添加账号' : '尚未配置') : label}
            </span>
            {planTag && !longPlan && planTag !== label && (
              <span className="shrink-0 text-[11px] text-muted-foreground">{planTag}</span>
            )}
            <span className="mr-auto" />
            {active && activeExpired ? (
              <span className="shrink-0 text-[11px] text-muted-foreground">当前账号</span>
            ) : active && (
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

        {activeExpired ? expiredRow(label, active?.id) : !current && standby.length > 0 ? (
          <p className="text-xs leading-relaxed text-muted-foreground">请选择下方账号，设为本机默认。</p>
        ) : current && item.source?.endsWith('-pending') ? (
          <p aria-live="polite" className="text-xs text-muted-foreground">
            {isProviderRefreshing ? '正在查询此账号的最新额度…' : '额度待刷新'}
          </p>
        ) : needsSetup ? (
          <p data-testid={`quota-muted-state-${key}`} className="text-xs leading-relaxed text-muted-foreground">
            {pool ? '已安装，可添加官方号或 API。' : '已安装，请在终端登录后刷新额度。'}
          </p>
        ) : children}

        {!activeExpired && (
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
        )}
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

      {resolvedSkippedSessions.length > 0 && (
        <ul
          data-testid={`quota-skipped-sessions-${key}`}
          className="space-y-1.5 rounded-sm border border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--surface-hover)_45%,transparent)] px-2.5 py-2 text-xs"
        >
          {resolvedSkippedSessions.map((entry) => (
            <li
              key={entry.ptyKey}
              data-testid={
                entry.state === 'idle_ready'
                  ? `quota-skipped-ready-${entry.ptyKey}`
                  : `quota-skipped-item-${entry.ptyKey}`
              }
              data-skip-state={entry.state}
              className={`flex items-center justify-between gap-2 rounded-sm px-1.5 py-1 ${
                entry.state === 'idle_ready'
                  ? 'bg-[color-mix(in_srgb,var(--gba-blue)_10%,transparent)]'
                  : ''
              }`}
            >
              <div className="min-w-0 flex-1">
                <span className="font-medium text-foreground">{entry.displayName}</span>
                <span className="ml-1.5 text-[11px] text-muted-foreground">
                  {entry.state === 'idle_ready'
                    ? '已转闲，可切到新账号'
                    : entry.state === 'shared_session'
                      ? '共享会话，已跳过防并发写坏'
                      : entry.state === 'draft'
                        ? '有草稿，转闲后提醒切号'
                        : '忙中，转闲后提醒切号'}
                </span>
              </div>
              {entry.state === 'idle_ready' && (
                <button
                  type="button"
                  data-testid={`quota-skipped-reopen-${entry.ptyKey}`}
                  disabled={saving}
                  onClick={() => reopenSkippedSession(entry.ptyKey)}
                  className="friday-gba-btn-secondary shrink-0 px-2 py-0.5 text-[11px] font-medium disabled:opacity-50"
                >
                  切到新账号
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {notice && (
        <div role="status" className="flex items-start justify-between gap-2 text-xs leading-5 text-muted-foreground">
          <span className="min-w-0 break-words">{notice.text}</span>
          <button type="button" aria-label="关闭提示" onClick={dismiss}><X className="h-4 w-4" /></button>
        </div>
      )}

      {previous && (notice?.rollback || sessions?.nonResumableCount) ? (
        <button type="button" className="self-start text-xs font-medium text-primary" disabled={saving}
          onClick={() => activateAccount(previous)}>切回 {previous.label}</button>
      ) : null}

      {pool && standby.length > 0 && (
        <ul className="space-y-2.5" data-testid={`quota-standby-list-${key}`}>
          {standby.map((account) => {
            const standbyBlocked = isStandbyRefreshBlocked(account);
            const isAccountRefreshing = Boolean(refreshingAccounts[account.id]);
            const cached = account.cachedQuota;
            const expired = account.kind === 'official' && cached?.status === 'auth_expired';
            const capturedText = formatRelativeUpdatedAt(cached?.capturedAt, nowMs);
            const isManagedDirStandby = getQuotaAccountStorageKind(account) === 'managed_dir';
            const standbyHost = account.kind === 'api' ? formatEndpointHost(account.baseUrl) : null;
            const standbyDetail = [standbyHost, account.model].filter((v) => v && v !== account.label);
            const emptyHint = standbyBlocked
              ? '切到这个号后才能查额度'
              : isAccountRefreshing
                ? '正在查询额度…'
                : '额度待刷新';
            const refreshTooltip = standbyBlocked
              ? AGY_STANDBY_REFRESH_TOOLTIP
              : isManagedDirStandby
                ? `刷新 ${account.label} 实时额度`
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
                    {!expired && (
                      <button
                        type="button"
                        className={button}
                        disabled={saving}
                        onClick={() => activateAccount(account)}
                      >
                        {!current ? '使用' : '切换'}
                      </button>
                    )}
                    {more(account)}
                  </div>
                  {standbyDetail.length > 0 && (
                    <div className="truncate text-[11px] text-muted-foreground">
                      {standbyDetail.join(' · ')}
                    </div>
                  )}
                </div>

                {expired ? expiredRow(account.label, account.id) : cached ? (
                  <QuotaCompactMetrics
                    provider={item.provider}
                    status={cached.status}
                    groups={cached.groups}
                    balances={cached.balances}
                    errorMessage={cached.errorMessage}
                    nowMs={nowMs}
                    percentMode={percentMode}
                    testIdPrefix={`quota-standby-${account.id}`}
                    emptyHint={emptyHint}
                  />
                ) : (
                  <p className="text-[11px] text-muted-foreground">{emptyHint}</p>
                )}

                {!expired && (
                  <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span className="truncate" data-testid={`quota-standby-time-${account.id}`}>
                      {capturedText ? `${capturedText} ${isManagedDirStandby ? '实时' : '快照'}` : ''}
                    </span>
                    <button
                      type="button"
                      data-testid={`quota-standby-refresh-${account.id}`}
                      title={refreshTooltip}
                      aria-label={refreshTooltip}
                      disabled={standbyBlocked || isAccountRefreshing || saving}
                      onClick={() => void handleStandbyRefresh(account)}
                      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors ${
                        standbyBlocked
                          ? 'cursor-not-allowed opacity-35'
                          : 'hover:bg-[var(--surface-hover)] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45'
                      }`}
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${isAccountRefreshing ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {pool && provider && (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--surface-hairline)] pt-2.5 text-xs">
          <span
            className="min-w-0 truncate text-muted-foreground"
            title="当前账号撞限后自动切换到下一个可用账号"
          >
            撞限自动切号
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={autoSwitchOnLimit}
            aria-label={`${title} 撞限自动切号`}
            data-testid={`quota-auto-switch-${key}`}
            disabled={togglingAutoSwitch || saving || unavailable}
            onClick={() => void handleToggleAutoSwitch()}
            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
              autoSwitchOnLimit
                ? 'border-primary bg-primary'
                : 'border-[var(--surface-hairline)] bg-[var(--gba-slot)]'
            }`}
          >
            <span
              aria-hidden="true"
              className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
                autoSwitchOnLimit ? 'translate-x-[17px]' : 'translate-x-[2px]'
              }`}
            />
          </button>
        </div>
      )}
    </section>
  );
}

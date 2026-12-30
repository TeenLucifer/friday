import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, CheckCircle2, Clock, RefreshCw, RotateCcw } from 'lucide-react';

import {
  formatNeedsYouResetCountdown,
  NEEDS_YOU_CATEGORY_META,
  NEEDS_YOU_CATEGORY_ORDER,
  type NeedsYouAggregationResult,
  type NeedsYouCategory,
  type NeedsYouItem,
} from '@/shared/needsYouAggregation';
import {
  PixelCloseIcon,
  restoreFocusSafely,
  useOverlayLayer,
} from '@/shared/ui';

export type NeedsYouInboxDrawerProps = {
  open: boolean;
  onClose: () => void;
  aggregation: NeedsYouAggregationResult;
  triggerRef?: RefObject<HTMLElement | null>;
  activeNodeLabel?: string | null;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  onJumpToItem: (item: NeedsYouItem) => void;
  onResumeAutoWakeup?: (channelId: string) => void | Promise<unknown>;
  onDismissItem?: (item: NeedsYouItem) => void;
  onDismissAll?: () => void;
};

type CategoryFilter = 'all' | NeedsYouCategory;

function getCategoryAccentVar(category: NeedsYouCategory): string {
  switch (category) {
    case 'needs_decision':
      return 'var(--gba-gold-text, #975800)';
    case 'quota_limit':
      return '#D73447';
    case 'circuit_or_offline':
      return '#C84B31';
    case 'session_reopen':
      return 'var(--gba-blue, #2563EB)';
  }
}

export default function NeedsYouInboxDrawer(props: NeedsYouInboxDrawerProps) {
  if (!props.open) {
    return null;
  }
  return <NeedsYouInboxDrawerContent {...props} />;
}

function NeedsYouInboxDrawerContent({
  open,
  onClose,
  aggregation,
  triggerRef,
  activeNodeLabel,
  isRefreshing = false,
  onRefresh,
  onJumpToItem,
  onResumeAutoWakeup,
  onDismissItem,
  onDismissAll,
}: NeedsYouInboxDrawerProps) {
  const [activeFilter, setActiveFilter] = useState<CategoryFilter>('all');
  const [tickNowMs, setTickNowMs] = useState<number>(() => Date.now());
  const [resumingChannelId, setResumingChannelId] = useState<string | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);

  const effectiveFilter: CategoryFilter =
    activeFilter !== 'all' && aggregation.byCategoryCount[activeFilter] === 0
      ? 'all'
      : activeFilter;

  const handleCloseWithFocusRestore = useCallback(() => {
    onClose();
    const triggerEl = triggerRef?.current ?? null;
    if (triggerEl) {
      queueMicrotask(() => {
        restoreFocusSafely(triggerEl);
      });
    }
  }, [onClose, triggerRef]);

  useOverlayLayer({
    open,
    kind: 'popover',
    closeOnEscape: true,
    onClose: handleCloseWithFocusRestore,
  });

  // Live 30s tick for quota reset countdown badges while the drawer is open.
  const hasCountdownItems = useMemo(
    () => aggregation.items.some((item) => Boolean(item.resetAt)),
    [aggregation.items],
  );
  useEffect(() => {
    if (!open || !hasCountdownItems || typeof window === 'undefined') return undefined;
    const timer = window.setInterval(() => {
      setTickNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasCountdownItems, open]);

  // Outside click closes the drawer quietly without stealing focus from whatever the user clicked.
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (drawerRef.current?.contains(target)) return;
      if (triggerRef?.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [onClose, open, triggerRef]);

  // Move keyboard focus smoothly into the drawer shell on open (preventScroll keeps layout steady).
  useEffect(() => {
    if (!open) return;
    const el = drawerRef.current;
    if (el && typeof document !== 'undefined' && !el.contains(document.activeElement)) {
      el.focus({ preventScroll: true });
    }
  }, [open]);

  const filteredItems = useMemo(() => {
    if (effectiveFilter === 'all') return aggregation.items;
    return aggregation.items.filter((item) => item.category === effectiveFilter);
  }, [aggregation.items, effectiveFilter]);

  const handleJumpClick = useCallback(
    (item: NeedsYouItem) => {
      onClose();
      onJumpToItem(item);
    },
    [onClose, onJumpToItem],
  );

  const handleResumeClick = useCallback(
    async (channelId: string) => {
      if (!onResumeAutoWakeup || resumingChannelId) return;
      setResumingChannelId(channelId);
      try {
        await onResumeAutoWakeup(channelId);
      } finally {
        setResumingChannelId((current) => (current === channelId ? null : current));
      }
    },
    [onResumeAutoWakeup, resumingChannelId],
  );

  const drawerNode = (
    <div
      ref={drawerRef}
      role="dialog"
      aria-modal="false"
      aria-label="等你拍板 · 待处理聚合抽屉"
      tabIndex={-1}
      data-testid="needs-you-inbox-drawer"
      data-overlay-managed="true"
      data-escape-layer="needs-you-inbox-drawer"
      className="friday-gba-step-enter fixed bottom-3 left-[52px] z-[9350] flex max-h-[min(560px,calc(100vh-24px))] w-[min(372px,calc(100vw-68px))] flex-col border border-[var(--surface-hairline)] bg-[var(--surface-card)] text-foreground shadow-[0_18px_48px_rgba(0,0,0,0.22)] outline-none [clip-path:var(--gba-cut)] dark:bg-[#161920] dark:shadow-[0_20px_56px_rgba(0,0,0,0.55)]"
    >
      {/* Header: Title + total badge + read-only active node label (NO node switcher!) + refresh + close */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--surface-hairline)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-[13px] font-semibold tracking-tight text-foreground">
            等你拍板
          </h2>
          {aggregation.totalCount > 0 && (
            <span
              data-testid="needs-you-drawer-total"
              className="inline-flex h-4 min-w-[18px] shrink-0 items-center justify-center px-1.5 text-[10px] font-semibold tabular-nums leading-none text-white [clip-path:var(--gba-cut-sm)]"
              style={{ backgroundColor: '#D73447' }}
            >
              {aggregation.totalCount > 99 ? '99+' : aggregation.totalCount}
            </span>
          )}
          {activeNodeLabel && (
            <span
              data-testid="needs-you-readonly-node-tag"
              title={`当前查看节点：${activeNodeLabel}（切换机台请使用左上角精灵球）`}
              className="truncate border border-[var(--surface-hairline)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground [clip-path:var(--gba-cut-sm)]"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--surface-hover) 65%, transparent)',
              }}
            >
              {activeNodeLabel}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {aggregation.totalCount > 0 && onDismissAll && (
            <button
              type="button"
              data-testid="needs-you-dismiss-all-button"
              aria-label="忽略全部待处理项"
              title="忽略当前列表中的全部待处理项"
              onClick={onDismissAll}
              className="inline-flex h-6 items-center px-1.5 text-[11px] font-medium text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
            >
              全部忽略
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              data-testid="needs-you-refresh-button"
              aria-label="刷新待处理状态"
              title="刷新待处理状态"
              disabled={isRefreshing}
              onClick={onRefresh}
              className="flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
            </button>
          )}
          <button
            type="button"
            data-testid="needs-you-close-button"
            aria-label="关闭待处理抽屉"
            title="关闭 (Esc)"
            onClick={handleCloseWithFocusRestore}
            className="flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* Category filter bar (only rendered when >= 1 blocker exists) */}
      {aggregation.totalCount > 0 && (
        <div
          role="tablist"
          aria-label="阻塞类别筛选"
          className="flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--surface-hairline)] px-3 py-2"
        >
          <button
            type="button"
            role="tab"
            data-testid="needs-you-filter-all"
            aria-selected={effectiveFilter === 'all'}
            onClick={() => setActiveFilter('all')}
            className="inline-flex items-center gap-1 border px-2 py-1 text-[11px] font-medium leading-none transition-colors [clip-path:var(--gba-cut-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
            style={
              effectiveFilter === 'all'
                ? {
                    borderColor: 'color-mix(in srgb, var(--gba-blue, #2563EB) 45%, transparent)',
                    backgroundColor: 'color-mix(in srgb, var(--gba-blue, #2563EB) 14%, transparent)',
                    color: 'var(--gba-blue, #2563EB)',
                  }
                : {
                    borderColor: 'var(--surface-hairline)',
                    backgroundColor: 'transparent',
                    color: 'var(--muted-foreground)',
                  }
            }
          >
            <span>全部</span>
            <span className="tabular-nums opacity-80">{aggregation.totalCount}</span>
          </button>

          {NEEDS_YOU_CATEGORY_ORDER.map((category) => {
            const count = aggregation.byCategoryCount[category];
            if (count === 0) return null;
            const selected = effectiveFilter === category;
            const accent = getCategoryAccentVar(category);
            return (
              <button
                key={category}
                type="button"
                role="tab"
                data-testid={`needs-you-filter-${category}`}
                aria-selected={selected}
                onClick={() => setActiveFilter(category)}
                className="inline-flex items-center gap-1 border px-2 py-1 text-[11px] font-medium leading-none transition-colors [clip-path:var(--gba-cut-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
                style={
                  selected
                    ? {
                        borderColor: `color-mix(in srgb, ${accent} 48%, transparent)`,
                        backgroundColor: `color-mix(in srgb, ${accent} 14%, transparent)`,
                        color: accent,
                      }
                    : {
                        borderColor: 'var(--surface-hairline)',
                        backgroundColor: 'transparent',
                        color: 'var(--muted-foreground)',
                      }
                }
              >
                <span>{NEEDS_YOU_CATEGORY_META[category].shortLabel}</span>
                <span className="tabular-nums opacity-80">{count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Body: clean empty state or prioritized blocker list */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {aggregation.totalCount === 0 ? (
          <div
            data-testid="needs-you-empty-state"
            className="flex flex-col items-center justify-center px-3 py-8 text-center"
          >
            <div
              className="mb-2.5 flex h-9 w-9 items-center justify-center border [clip-path:var(--gba-cut-sm)]"
              style={{
                borderColor: 'color-mix(in srgb, var(--gba-green, #007A52) 32%, transparent)',
                backgroundColor: 'color-mix(in srgb, var(--gba-green, #007A52) 12%, transparent)',
                color: 'var(--gba-green, #007A52)',
              }}
            >
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
            </div>
            <p className="text-[13px] font-medium text-foreground">
              一切平稳，暂无待处理阻塞
            </p>
            <p className="mt-1 max-w-[270px] text-[11px] leading-relaxed text-muted-foreground">
              仅聚合等待拍板、额度撞限、熔断异常与切号待重开会话；运行中的员工不会制造噪音。
            </p>
          </div>
        ) : (
          <ul className="space-y-2" aria-label="待处理卡点列表">
            {filteredItems.map((item) => {
              const accent = getCategoryAccentVar(item.category);
              const countdown = formatNeedsYouResetCountdown(item.resetAt, tickNowMs);
              const resumeChannelId =
                item.actionTarget.kind === 'channel'
                && item.actionTarget.resumeAutoWakeup
                && onResumeAutoWakeup
                  ? item.actionTarget.channelId
                  : null;
              const isResuming = Boolean(resumeChannelId && resumingChannelId === resumeChannelId);

              return (
                <li
                  key={item.id}
                  data-testid={`needs-you-item-${item.id}`}
                  data-category={item.category}
                  className="border border-[var(--surface-hairline)] p-2.5 transition-colors [clip-path:var(--gba-cut-sm)]"
                  style={{
                    backgroundColor: `color-mix(in srgb, ${accent} 5%, var(--surface-card))`,
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span
                        className="inline-flex shrink-0 items-center px-1.5 py-0.5 text-[10px] font-semibold leading-none [clip-path:var(--gba-cut-sm)]"
                        style={{
                          backgroundColor: `color-mix(in srgb, ${accent} 16%, transparent)`,
                          color: accent,
                        }}
                      >
                        {item.badgeLabel}
                      </span>
                      {item.nodeName && (
                        <span className="truncate text-[10px] text-muted-foreground">
                          {item.nodeName}
                        </span>
                      )}
                    </div>

                    {countdown && (
                      <span
                        data-testid={`needs-you-countdown-${item.id}`}
                        className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium tabular-nums"
                        style={{ color: accent }}
                      >
                        <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span>{countdown}</span>
                      </span>
                    )}
                  </div>

                  <p className="mt-1.5 truncate text-[12px] font-semibold leading-snug text-foreground">
                    {item.title}
                  </p>
                  <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                    {item.description}
                  </p>

                  <div className="mt-2 flex items-center justify-end gap-2">
                    {onDismissItem && (
                      <button
                        type="button"
                        data-testid={`needs-you-dismiss-${item.id}`}
                        aria-label={`忽略 ${item.title}`}
                        onClick={() => onDismissItem(item)}
                        className="inline-flex items-center px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
                      >
                        忽略
                      </button>
                    )}

                    {resumeChannelId && (
                      <button
                        type="button"
                        data-testid={`needs-you-resume-${item.id}`}
                        disabled={isResuming}
                        onClick={() => void handleResumeClick(resumeChannelId)}
                        className="inline-flex items-center gap-1 border border-[var(--surface-hairline)] px-2 py-1 text-[11px] font-medium text-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] disabled:opacity-50"
                      >
                        <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span>{isResuming ? '恢复中…' : '恢复唤醒'}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      data-testid={`needs-you-action-${item.id}`}
                      onClick={() => handleJumpClick(item)}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold transition-colors [clip-path:var(--gba-cut-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
                      style={{
                        backgroundColor: `color-mix(in srgb, ${accent} 14%, transparent)`,
                        color: accent,
                      }}
                    >
                      <span>{item.actionLabel}</span>
                      <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) {
    return drawerNode;
  }
  return createPortal(drawerNode, document.body);
}

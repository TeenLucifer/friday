import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ArrowUpRight, Clock, RotateCcw } from 'lucide-react';

import { dispatchOpenWorkbenchDetail } from '@/modules/group-chat/ChatContextActionModals';
import { useGroupChatOptional } from '@/modules/group-chat/context/GroupChatContext';
import { useTasksSafe } from '@/modules/group-chat/useTasksSafe';
import {
  formatNeedsYouResetCountdown,
  type NeedsYouCategory,
  type NeedsYouItem,
} from '@/shared/needsYouAggregation';
import {
  PixelCloseIcon,
  restoreFocusSafely,
  useOverlayLayer,
} from '@/shared/ui';

export type AgentNeedsYouBadgeProps = {
  items: readonly NeedsYouItem[];
  agentName?: string | null;
  /** Compact mode for dense member list rows (`! 2`); non-compact shows top blocker label too. */
  compact?: boolean;
  testId?: string;
  /** Called right before executing a jump navigation (e.g. close an enclosing quick card). */
  onBeforeNavigate?: () => void;
  /** Optional custom navigation handler overriding default channel/quota/agent jumps. */
  onJumpToItem?: (item: NeedsYouItem) => void;
};

type PopoverPosition = {
  top: number;
  left: number;
};

const POPOVER_WIDTH = 312;
const POPOVER_ESTIMATED_HEIGHT = 280;
const VIEWPORT_MARGIN = 12;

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

function computePopoverPosition(triggerEl: HTMLElement | null): PopoverPosition {
  if (!triggerEl || typeof window === 'undefined') {
    return { top: 80, left: 80 };
  }
  const rect = triggerEl.getBoundingClientRect();
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 720;

  let left = rect.right - POPOVER_WIDTH;
  if (left < VIEWPORT_MARGIN) {
    left = Math.min(rect.left, vw - POPOVER_WIDTH - VIEWPORT_MARGIN);
  }
  left = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - POPOVER_WIDTH - VIEWPORT_MARGIN));

  let top = rect.bottom + 6;
  if (top + POPOVER_ESTIMATED_HEIGHT > vh - VIEWPORT_MARGIN && rect.top - POPOVER_ESTIMATED_HEIGHT > VIEWPORT_MARGIN) {
    top = Math.max(VIEWPORT_MARGIN, rect.top - POPOVER_ESTIMATED_HEIGHT - 6);
  } else {
    top = Math.max(VIEWPORT_MARGIN, Math.min(top, vh - 120));
  }

  return { top: Math.round(top), left: Math.round(left) };
}

type AgentNeedsYouPopoverContentProps = {
  items: readonly NeedsYouItem[];
  agentName?: string | null;
  pillAccent: string;
  position: PopoverPosition;
  popoverRef: MutableRefObject<HTMLDivElement | null>;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onClose: () => void;
  onJump: (item: NeedsYouItem) => void;
  onResumeAutoWakeup?: (channelId: string) => void | Promise<unknown>;
  resumingChannelId: string | null;
};

function AgentNeedsYouPopoverContent({
  items,
  agentName,
  pillAccent,
  position,
  popoverRef,
  onMouseEnter,
  onMouseLeave,
  onClose,
  onJump,
  onResumeAutoWakeup,
  resumingChannelId,
}: AgentNeedsYouPopoverContentProps) {
  const [tickNowMs, setTickNowMs] = useState<number>(() => Date.now());

  const hasCountdown = useMemo(
    () => items.some((item) => Boolean(item.resetAt)),
    [items],
  );
  useEffect(() => {
    if (!hasCountdown || typeof window === 'undefined') return undefined;
    const timer = window.setInterval(() => {
      setTickNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasCountdown]);

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-modal="false"
      aria-label={agentName ? `${agentName} 的待处理卡点` : '员工待处理卡点'}
      data-testid="agent-needs-you-popover"
      data-overlay-managed="true"
      data-escape-layer="agent-needs-you-popover"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      style={{ top: position.top, left: position.left, width: POPOVER_WIDTH }}
      className="friday-gba-step-enter fixed z-[9520] flex max-h-[min(360px,calc(100vh-24px))] flex-col border border-[var(--surface-hairline)] bg-[var(--surface-card)] text-foreground shadow-[0_16px_42px_rgba(0,0,0,0.24)] outline-none [clip-path:var(--gba-cut)] dark:bg-[#161920] dark:shadow-[0_20px_52px_rgba(0,0,0,0.58)]"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--surface-hairline)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <AlertTriangle
            className="h-3.5 w-3.5 shrink-0"
            style={{ color: pillAccent }}
            aria-hidden="true"
          />
          <span className="truncate text-[12px] font-semibold text-foreground">
            {agentName ? `${agentName} · 待处理` : '待处理卡点'}
          </span>
          <span
            className="inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center px-1 text-[10px] font-semibold tabular-nums leading-none text-white [clip-path:var(--gba-cut-sm)]"
            style={{ backgroundColor: pillAccent }}
          >
            {items.length}
          </span>
        </div>

        <button
          type="button"
          data-testid="agent-needs-you-popover-close"
          aria-label="关闭卡点详情"
          title="关闭 (Esc)"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onClose}
          className="flex h-6 w-6 shrink-0 items-center justify-center text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
        >
          <PixelCloseIcon className="h-3 w-3" />
        </button>
      </header>

      <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5" aria-label="员工卡点列表">
        {items.map((item) => {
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
              data-testid={`agent-needs-you-item-${item.id}`}
              data-category={item.category}
              className="border border-[var(--surface-hairline)] p-2 [clip-path:var(--gba-cut-sm)]"
              style={{
                backgroundColor: `color-mix(in srgb, ${accent} 6%, var(--surface-card))`,
              }}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span
                  className="inline-flex shrink-0 items-center px-1.5 py-0.5 text-[10px] font-semibold leading-none [clip-path:var(--gba-cut-sm)]"
                  style={{
                    backgroundColor: `color-mix(in srgb, ${accent} 16%, transparent)`,
                    color: accent,
                  }}
                >
                  {item.badgeLabel}
                </span>
                {countdown && (
                  <span
                    data-testid={`agent-needs-you-countdown-${item.id}`}
                    className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium tabular-nums"
                    style={{ color: accent }}
                  >
                    <Clock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                    <span>{countdown}</span>
                  </span>
                )}
              </div>

              <p className="mt-1 truncate text-[12px] font-semibold leading-snug text-foreground">
                {item.title}
              </p>
              <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                {item.description}
              </p>

              <div className="mt-2 flex items-center justify-end gap-1.5">
                {resumeChannelId && (
                  <button
                    type="button"
                    data-testid={`agent-needs-you-resume-${item.id}`}
                    disabled={isResuming}
                    onClick={() => void onResumeAutoWakeup?.(resumeChannelId)}
                    className="inline-flex items-center gap-1 border border-[var(--surface-hairline)] px-1.5 py-0.5 text-[10px] font-medium text-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] disabled:opacity-50"
                  >
                    <RotateCcw className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                    <span>{isResuming ? '恢复中…' : '恢复唤醒'}</span>
                  </button>
                )}

                <button
                  type="button"
                  data-testid={`agent-needs-you-action-${item.id}`}
                  onClick={() => onJump(item)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold transition-colors [clip-path:var(--gba-cut-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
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
    </div>
  );
}

/**
 * Per-agent Needs You blocker pill + hover/click detail popover:
 * - Renders `null` when `items.length === 0` (zero noise for normal running/idle agents).
 * - Registered on Wave 1 `overlayStack` so `Escape` closes the popover before any parent modal/card
 *   and safely restores focus to the trigger pill without scrolling.
 */
export function AgentNeedsYouBadge({
  items,
  agentName,
  compact = false,
  testId = 'agent-needs-you-badge',
  onBeforeNavigate,
  onJumpToItem,
}: AgentNeedsYouBadgeProps) {
  const groupChat = useGroupChatOptional();
  const tasksCtx = useTasksSafe();

  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [position, setPosition] = useState<PopoverPosition>({ top: 80, left: 80 });
  const [resumingChannelId, setResumingChannelId] = useState<string | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);

  const open = items.length > 0 && (pinnedOpen || hoverOpen);

  const clearHoverTimer = useCallback(() => {
    if (hoverCloseTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const closePopover = useCallback(
    (restoreFocus = false) => {
      clearHoverTimer();
      setPinnedOpen(false);
      setHoverOpen(false);
      if (restoreFocus && triggerRef.current) {
        const triggerEl = triggerRef.current;
        queueMicrotask(() => {
          restoreFocusSafely(triggerEl);
        });
      }
    },
    [clearHoverTimer],
  );

  useOverlayLayer({
    open,
    kind: 'popover',
    closeOnEscape: true,
    onClose: () => closePopover(true),
  });

  // Dismiss pinned popover on outside click without stealing trigger clicks.
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      closePopover(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [closePopover, open]);

  const handleJump = useCallback(
    (item: NeedsYouItem) => {
      closePopover(false);
      onBeforeNavigate?.();
      if (onJumpToItem) {
        onJumpToItem(item);
        return;
      }
      const target = item.actionTarget;
      if (target.kind === 'quota') {
        tasksCtx?.workspaceActions?.openQuotaBoard?.();
        return;
      }
      if (target.kind === 'agent') {
        dispatchOpenWorkbenchDetail({
          kind: 'agent',
          id: target.agentId,
          nodeId: target.nodeId,
        });
        return;
      }
      if (target.kind === 'channel') {
        if (groupChat?.openGroupChat) {
          groupChat.openGroupChat(target.channelId);
        } else {
          groupChat?.selectChannel?.(target.channelId);
        }
        if (target.msgUid && groupChat?.jumpToMessageAround) {
          void groupChat.jumpToMessageAround(target.channelId, target.msgUid);
        }
      }
    },
    [closePopover, groupChat, onBeforeNavigate, onJumpToItem, tasksCtx?.workspaceActions],
  );

  const handleResumeAutoWakeup = useCallback(
    async (channelId: string) => {
      if (!groupChat?.resumeAutoWakeup || resumingChannelId) return;
      setResumingChannelId(channelId);
      try {
        await groupChat.resumeAutoWakeup(channelId);
      } finally {
        setResumingChannelId((current) => (current === channelId ? null : current));
      }
    },
    [groupChat, resumingChannelId],
  );

  if (items.length === 0) {
    return null;
  }

  const hasCritical = items.some((item) => item.severity === 'critical');
  const pillAccent = hasCritical ? '#D73447' : 'var(--gba-gold-text, #975800)';
  const topItem = items[0]!;
  const labelPrefix = agentName?.trim() ? `${agentName.trim()} 有 ` : '';
  const ariaLabel = `${labelPrefix}${items.length} 项待处理卡点（点击查看详情）`;

  const handleOpenHover = () => {
    clearHoverTimer();
    setPosition(computePopoverPosition(triggerRef.current));
    setHoverOpen(true);
  };

  const handleScheduleHoverClose = () => {
    if (pinnedOpen) return;
    clearHoverTimer();
    if (typeof window === 'undefined') {
      setHoverOpen(false);
      return;
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setHoverOpen(false);
    }, 160);
  };

  const popoverNode = open ? (
    <AgentNeedsYouPopoverContent
      items={items}
      agentName={agentName}
      pillAccent={pillAccent}
      position={position}
      popoverRef={popoverRef}
      onMouseEnter={clearHoverTimer}
      onMouseLeave={handleScheduleHoverClose}
      onClose={() => closePopover(true)}
      onJump={handleJump}
      onResumeAutoWakeup={groupChat?.resumeAutoWakeup ? handleResumeAutoWakeup : undefined}
      resumingChannelId={resumingChannelId}
    />
  ) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={testId}
        data-blocker-count={items.length}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`${topItem.badgeLabel}：${topItem.title}${items.length > 1 ? ` 等 ${items.length} 项` : ''}`}
        onMouseEnter={handleOpenHover}
        onMouseLeave={handleScheduleHoverClose}
        onMouseDown={(event) => {
          event.stopPropagation();
          event.preventDefault();
        }}
        onClick={(event) => {
          event.stopPropagation();
          clearHoverTimer();
          setPosition(computePopoverPosition(triggerRef.current));
          setPinnedOpen((prev) => {
            const next = !prev;
            if (!next) {
              setHoverOpen(false);
            }
            return next;
          });
        }}
        className={`inline-flex shrink-0 items-center gap-1 border font-semibold tabular-nums leading-none transition-colors [clip-path:var(--gba-cut-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] ${
          compact ? 'h-5 px-1.5 text-[10px]' : 'h-5 px-2 text-[11px]'
        }`}
        style={{
          borderColor: `color-mix(in srgb, ${pillAccent} 40%, transparent)`,
          backgroundColor: `color-mix(in srgb, ${pillAccent} 14%, transparent)`,
          color: pillAccent,
        }}
      >
        <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
        {compact ? (
          <span>{items.length > 9 ? '9+' : items.length}</span>
        ) : (
          <span>
            {topItem.badgeLabel}
            {items.length > 1 ? ` +${items.length - 1}` : ''}
          </span>
        )}
      </button>

      {popoverNode && (typeof document !== 'undefined' && document.body
        ? createPortal(popoverNode, document.body)
        : popoverNode)}
    </>
  );
}

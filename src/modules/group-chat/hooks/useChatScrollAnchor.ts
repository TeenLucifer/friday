import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';

import { buildLegacyMessageSortKey, compareHlc } from '@shared/sync-contract';
import type { GroupMessage } from '@/shared/types';

const BOTTOM_THRESHOLD_PX = 48;
const AWAY_FROM_BOTTOM_THRESHOLD_PX = 240;
const TOP_AUTOLOAD_THRESHOLD_PX = 80;
const TOP_AUTOLOAD_COOLDOWN_MS = 150;

function getMessageSortKey(msg: GroupMessage | undefined): string | null {
  if (!msg) return null;
  const explicit = msg.sortKey?.trim();
  if (explicit) return explicit;
  return buildLegacyMessageSortKey(msg.createdAt || new Date(0).toISOString(), msg.msgUid);
}

type PendingScrollAnchor = {
  channelId: string;
  prevScrollHeight: number;
  prevScrollTop: number;
  prevFirstMsgUid: string | null;
};

export type UseChatScrollAnchorOptions = {
  activeChannelId: string;
  effectiveActive: boolean;
  messages: readonly GroupMessage[];
  hasMore: boolean;
  isLoading: boolean;
  isLoadingOlder: boolean;
  activeChannelUnread: number;
  /** When true (e.g. boss reading agent-to-agent oversight DM), never fires markRead. */
  skipMarkRead?: boolean;
  /** When true (viewing searched history around an anchor message), suspend auto-scroll-to-bottom and enable downward paging. */
  isHistoryBrowseMode?: boolean;
  hasMoreAfter?: boolean;
  isLoadingAfter?: boolean;
  loadNewerMessages?: () => Promise<void>;
  loadOlderMessages: (channelId?: string) => Promise<void>;
  markRead: (lastReadSortKey?: string, channelId?: string) => Promise<void>;
};

/**
 * Manages message-list scroll anchoring for GroupChatPanel:
 * - keeps the viewport glued to the bottom while anchored (including async media growth);
 * - preserves reading offset when older pages prepend into the DOM;
 * - auto-loads older history near top after active user scrolling;
 * - tracks `isAwayFromBottom` and `pendingNewCount` for the jump-to-bottom pill.
 */
export function useChatScrollAnchor({
  activeChannelId,
  effectiveActive,
  messages,
  hasMore,
  isLoading,
  isLoadingOlder,
  activeChannelUnread,
  skipMarkRead = false,
  isHistoryBrowseMode = false,
  hasMoreAfter = false,
  isLoadingAfter = false,
  loadNewerMessages,
  loadOlderMessages,
  markRead,
}: UseChatScrollAnchorOptions) {
  const [isAwayFromBottom, setIsAwayFromBottom] = useState(false);
  const [pendingNewCount, setPendingNewCount] = useState(0);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const messageListInnerRef = useRef<HTMLDivElement | null>(null);
  const topSentinelRef = useRef<HTMLDivElement | null>(null);

  const isAtBottomRef = useRef(true);
  const hasUserScrolledRef = useRef(false);
  const isProgrammaticScrollRef = useRef(false);
  const programmaticScrollFrameRef = useRef<number | null>(null);
  const lastProgrammaticScrollTopRef = useRef<number | null>(null);
  const lastAutoLoadAtRef = useRef(0);
  const lastAutoLoadAfterAtRef = useRef(0);
  const pendingAnchorRef = useRef<PendingScrollAnchor | null>(null);
  const prevTailRef = useRef<{ channelId: string; latestSortKey: string | null }>({
    channelId: activeChannelId,
    latestSortKey: null,
  });
  const isSmoothScrollingBottomRef = useRef(false);
  const smoothScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMarkedByChannelRef = useRef<Record<string, string>>({});
  const lastActiveChannelIdRef = useRef<string>(activeChannelId);
  const savedReadingScrollByChannelRef = useRef<Map<string, { scrollTop: number; isAway: boolean }>>(
    new Map(),
  );
  const pendingRestoreScrollRef = useRef<{ channelId: string; scrollTop: number } | null>(null);
  const restoreScrollFrameRef = useRef<number | null>(null);

  const latestSortKey = getMessageSortKey(messages[messages.length - 1]);

  useEffect(
    () => () => {
      if (smoothScrollTimerRef.current) {
        clearTimeout(smoothScrollTimerRef.current);
        smoothScrollTimerRef.current = null;
      }
      if (programmaticScrollFrameRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(programmaticScrollFrameRef.current);
        programmaticScrollFrameRef.current = null;
      }
      if (restoreScrollFrameRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(restoreScrollFrameRef.current);
        restoreScrollFrameRef.current = null;
      }
    },
    [],
  );

  const markProgrammaticScroll = useCallback((el: HTMLDivElement) => {
    isProgrammaticScrollRef.current = true;
    lastProgrammaticScrollTopRef.current = el.scrollTop;
    if (programmaticScrollFrameRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(programmaticScrollFrameRef.current);
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      programmaticScrollFrameRef.current = window.requestAnimationFrame(() => {
        programmaticScrollFrameRef.current = null;
        isProgrammaticScrollRef.current = false;
      });
    } else {
      isProgrammaticScrollRef.current = false;
    }
  }, []);

  const scrollToBottom = useCallback(
    (behavior: 'auto' | 'smooth' = 'auto') => {
      const el = scrollContainerRef.current;
      if (!el) return;
      if (smoothScrollTimerRef.current) {
        clearTimeout(smoothScrollTimerRef.current);
        smoothScrollTimerRef.current = null;
      }
      if (behavior === 'smooth' && typeof el.scrollTo === 'function') {
        isSmoothScrollingBottomRef.current = true;
        smoothScrollTimerRef.current = setTimeout(() => {
          isSmoothScrollingBottomRef.current = false;
          smoothScrollTimerRef.current = null;
        }, 450);
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
        markProgrammaticScroll(el);
      } else {
        isSmoothScrollingBottomRef.current = false;
        el.scrollTop = el.scrollHeight;
        markProgrammaticScroll(el);
      }
      isAtBottomRef.current = true;
      setIsAwayFromBottom(false);
      setPendingNewCount(0);
    },
    [markProgrammaticScroll],
  );

  const maybeMarkLatestRead = useCallback(() => {
    if (skipMarkRead || isHistoryBrowseMode || !effectiveActive || !latestSortKey) return;
    const prevMarked = lastMarkedByChannelRef.current[activeChannelId] ?? null;
    if (activeChannelUnread <= 0 && prevMarked !== null && compareHlc(prevMarked, latestSortKey) >= 0) {
      return;
    }
    lastMarkedByChannelRef.current[activeChannelId] = latestSortKey;
    void markRead(latestSortKey, activeChannelId);
  }, [activeChannelId, activeChannelUnread, effectiveActive, isHistoryBrowseMode, latestSortKey, markRead, skipMarkRead]);

  const triggerLoadNewer = useCallback(() => {
    if (!isHistoryBrowseMode || !hasMoreAfter || isLoadingAfter || isLoading || !loadNewerMessages) return;
    const now = Date.now();
    if (now - lastAutoLoadAfterAtRef.current < TOP_AUTOLOAD_COOLDOWN_MS) return;
    lastAutoLoadAfterAtRef.current = now;
    void loadNewerMessages();
  }, [hasMoreAfter, isHistoryBrowseMode, isLoading, isLoadingAfter, loadNewerMessages]);

  const triggerLoadOlder = useCallback(() => {
    if (!hasMore || isLoadingOlder || isLoading || messages.length === 0) return;
    const now = Date.now();
    if (now - lastAutoLoadAtRef.current < TOP_AUTOLOAD_COOLDOWN_MS) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    lastAutoLoadAtRef.current = now;
    pendingAnchorRef.current = {
      channelId: activeChannelId,
      prevScrollHeight: el.scrollHeight,
      prevScrollTop: el.scrollTop,
      prevFirstMsgUid: messages[0]?.msgUid ?? null,
    };
    void loadOlderMessages(activeChannelId);
  }, [activeChannelId, hasMore, isLoading, isLoadingOlder, loadOlderMessages, messages]);

  // Preserve exact reading viewport position right after older messages prepend into the DOM.
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    const el = scrollContainerRef.current;
    if (!anchor || !el) return;
    if (anchor.channelId !== activeChannelId) {
      pendingAnchorRef.current = null;
      return;
    }
    const currentFirstMsgUid = messages[0]?.msgUid ?? null;
    if (
      currentFirstMsgUid !== null
      && anchor.prevFirstMsgUid !== null
      && currentFirstMsgUid !== anchor.prevFirstMsgUid
    ) {
      const heightDelta = el.scrollHeight - anchor.prevScrollHeight;
      el.scrollTop = anchor.prevScrollTop + Math.max(0, heightDelta);
      markProgrammaticScroll(el);
      pendingAnchorRef.current = null;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      isAtBottomRef.current = distanceFromBottom <= BOTTOM_THRESHOLD_PX;
      setIsAwayFromBottom(distanceFromBottom > AWAY_FROM_BOTTOM_THRESHOLD_PX);
      return;
    }
    if (!isLoadingOlder) {
      pendingAnchorRef.current = null;
    }
  }, [activeChannelId, isLoadingOlder, markProgrammaticScroll, messages]);

  // Keep viewport tightly anchored to the bottom before paint on channel switch, tab activation, and async page load finish.
  useLayoutEffect(() => {
    if (!effectiveActive || isHistoryBrowseMode) return;
    if (pendingAnchorRef.current) return;
    if (!isAtBottomRef.current || hasUserScrolledRef.current) return;
    scrollToBottom('auto');
  }, [activeChannelId, effectiveActive, isHistoryBrowseMode, isLoading, messages.length, scrollToBottom]);

  // Keep viewport glued to the bottom when async images, collapsible Markdown blocks,
  // or a docked bottom companion terminal drawer change inner or viewport height while anchored.
  useEffect(() => {
    if (!effectiveActive || isHistoryBrowseMode || typeof ResizeObserver !== 'function') return undefined;
    const inner = messageListInnerRef.current;
    const container = scrollContainerRef.current;
    if (!inner && !container) return undefined;
    const observer = new ResizeObserver(() => {
      const pendingRestore = pendingRestoreScrollRef.current;
      if (pendingRestore && pendingRestore.channelId === activeChannelId && container) {
        if (container.clientHeight > 0 && container.scrollHeight > container.clientHeight) {
          container.scrollTop = pendingRestore.scrollTop;
          markProgrammaticScroll(container);
          pendingRestoreScrollRef.current = null;
        }
        return;
      }
      if (pendingAnchorRef.current) return;
      if (!isAtBottomRef.current || hasUserScrolledRef.current) return;
      scrollToBottom('auto');
    });
    if (inner) observer.observe(inner);
    if (container) observer.observe(container);
    return () => observer.disconnect();
  }, [activeChannelId, effectiveActive, isHistoryBrowseMode, markProgrammaticScroll, scrollToBottom]);

  // Auto-load older messages when the top sentinel enters view after the user has actively scrolled.
  useEffect(() => {
    if (typeof IntersectionObserver !== 'function') return undefined;
    const root = scrollContainerRef.current;
    const sentinel = topSentinelRef.current;
    if (!root || !sentinel || !hasMore || isLoadingOlder || isLoading || messages.length === 0) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!hasUserScrolledRef.current || isProgrammaticScrollRef.current) return;
        if (entries.some((entry) => entry.isIntersecting)) {
          triggerLoadOlder();
        }
      },
      {
        root,
        rootMargin: `${TOP_AUTOLOAD_THRESHOLD_PX}px 0px 0px 0px`,
        threshold: 0,
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, isLoading, isLoadingOlder, messages.length, triggerLoadOlder]);

  // Reset scroll anchor to latest message on channel switch, while preserving the user's
  // reading scroll position when reactivating the SAME channel after returning from another tab (NAV-05).
  useLayoutEffect(() => {
    if (!effectiveActive || isHistoryBrowseMode) {
      return undefined;
    }
    const prevChannelId = lastActiveChannelIdRef.current;
    lastActiveChannelIdRef.current = activeChannelId;
    const isSameChannelReactivation = prevChannelId === activeChannelId;
    const savedReading = isSameChannelReactivation
      ? savedReadingScrollByChannelRef.current.get(activeChannelId) ?? null
      : null;

    if (!isSameChannelReactivation) {
      savedReadingScrollByChannelRef.current.delete(prevChannelId);
      pendingRestoreScrollRef.current = null;
    }

    if (savedReading) {
      pendingAnchorRef.current = null;
      hasUserScrolledRef.current = true;
      isAtBottomRef.current = false;
      setIsAwayFromBottom(savedReading.isAway);
      prevTailRef.current = { channelId: activeChannelId, latestSortKey };

      const applySavedScroll = () => {
        const el = scrollContainerRef.current;
        if (!el) return;
        if (el.clientHeight > 0 && el.scrollHeight > el.clientHeight) {
          el.scrollTop = savedReading.scrollTop;
          markProgrammaticScroll(el);
          pendingRestoreScrollRef.current = null;
        } else {
          // Container still laying out after Dockview un-hide; keep pending for RAF / ResizeObserver.
          pendingRestoreScrollRef.current = {
            channelId: activeChannelId,
            scrollTop: savedReading.scrollTop,
          };
          el.scrollTop = savedReading.scrollTop;
          markProgrammaticScroll(el);
        }
      };

      applySavedScroll();
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        if (restoreScrollFrameRef.current !== null) {
          window.cancelAnimationFrame(restoreScrollFrameRef.current);
        }
        restoreScrollFrameRef.current = window.requestAnimationFrame(() => {
          restoreScrollFrameRef.current = null;
          const latestSaved = savedReadingScrollByChannelRef.current.get(activeChannelId);
          if (latestSaved && hasUserScrolledRef.current && !isAtBottomRef.current) {
            const el = scrollContainerRef.current;
            if (el && el.clientHeight > 0 && el.scrollHeight > el.clientHeight) {
              el.scrollTop = latestSaved.scrollTop;
              markProgrammaticScroll(el);
              pendingRestoreScrollRef.current = null;
            }
          }
        });
      }
      return undefined;
    }

    pendingRestoreScrollRef.current = null;
    pendingAnchorRef.current = null;
    hasUserScrolledRef.current = false;
    isAtBottomRef.current = true;
    prevTailRef.current = { channelId: activeChannelId, latestSortKey };
    scrollToBottom('auto');
    if (latestSortKey) {
      maybeMarkLatestRead();
    }
    return undefined;
    // Intentionally scoped to channel switch / tab activation so incoming messages never hijack history scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChannelId, effectiveActive, isHistoryBrowseMode]);

  // Handle newly arriving messages: follow bottom when anchored, or increment floating badge when reading history.
  useEffect(() => {
    if (isHistoryBrowseMode) return;
    const prev = prevTailRef.current;
    if (prev.channelId !== activeChannelId) {
      prevTailRef.current = { channelId: activeChannelId, latestSortKey };
      if (effectiveActive && isAtBottomRef.current) {
        scrollToBottom('auto');
        maybeMarkLatestRead();
      }
      return;
    }

    if (
      latestSortKey
      && (prev.latestSortKey === null || compareHlc(latestSortKey, prev.latestSortKey) > 0)
    ) {
      const previousLatestSortKey = prev.latestSortKey;
      prevTailRef.current = { channelId: activeChannelId, latestSortKey };
      if (isAtBottomRef.current || previousLatestSortKey === null) {
        if (effectiveActive) {
          scrollToBottom('auto');
          maybeMarkLatestRead();
        }
      } else {
        const addedCount = Math.max(
          1,
          messages.filter((msg) => {
            const sk = getMessageSortKey(msg);
            return sk !== null && compareHlc(sk, previousLatestSortKey) > 0;
          }).length,
        );
        setPendingNewCount((count) => count + addedCount);
      }
      return;
    }

    if (effectiveActive && isAtBottomRef.current && latestSortKey && activeChannelUnread > 0) {
      maybeMarkLatestRead();
    }
  }, [
    activeChannelId,
    activeChannelUnread,
    effectiveActive,
    latestSortKey,
    maybeMarkLatestRead,
    messages,
    scrollToBottom,
  ]);

  const resetScrollOnChannelSwitch = useCallback(() => {
    savedReadingScrollByChannelRef.current.delete(activeChannelId);
    pendingRestoreScrollRef.current = null;
    setIsAwayFromBottom(false);
    setPendingNewCount(0);
    pendingAnchorRef.current = null;
    hasUserScrolledRef.current = false;
  }, [activeChannelId]);

  const handleJumpToBottom = useCallback(() => {
    savedReadingScrollByChannelRef.current.delete(activeChannelId);
    pendingRestoreScrollRef.current = null;
    hasUserScrolledRef.current = false;
    scrollToBottom('smooth');
    maybeMarkLatestRead();
  }, [activeChannelId, maybeMarkLatestRead, scrollToBottom]);

  const markUserScrollIntent = useCallback(() => {
    pendingRestoreScrollRef.current = null;
    isProgrammaticScrollRef.current = false;
    hasUserScrolledRef.current = true;
  }, []);

  const handleMessageListPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target
        && typeof target.closest === 'function'
        && target.closest('button, a, img, input, textarea, [role="button"]')
      ) {
        return;
      }
      markUserScrollIntent();
    },
    [markUserScrollIntent],
  );

  const handleMessageListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        event.key === 'PageUp'
        || event.key === 'PageDown'
        || event.key === 'Home'
        || event.key === 'End'
        || event.key === 'ArrowUp'
        || event.key === 'ArrowDown'
        || event.key === ' '
      ) {
        markUserScrollIntent();
      }
    },
    [markUserScrollIntent],
  );

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    // Ignore layout collapse scroll events while the chat tab is hidden by Dockview (`display: none`).
    if (!effectiveActive || (el.clientHeight === 0 && el.scrollHeight === 0)) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= BOTTOM_THRESHOLD_PX;
    const matchesProgrammaticTop =
      lastProgrammaticScrollTopRef.current !== null
      && Math.abs(el.scrollTop - lastProgrammaticScrollTopRef.current) <= 2;

    if (isSmoothScrollingBottomRef.current) {
      if (nearBottom) {
        isSmoothScrollingBottomRef.current = false;
        if (smoothScrollTimerRef.current) {
          clearTimeout(smoothScrollTimerRef.current);
          smoothScrollTimerRef.current = null;
        }
        savedReadingScrollByChannelRef.current.delete(activeChannelId);
        pendingRestoreScrollRef.current = null;
        hasUserScrolledRef.current = false;
        isAtBottomRef.current = true;
        setIsAwayFromBottom(false);
        setPendingNewCount(0);
        maybeMarkLatestRead();
      }
      return;
    }

    if (isHistoryBrowseMode) {
      isAtBottomRef.current = false;
      setIsAwayFromBottom(true);
      if (el.scrollTop <= TOP_AUTOLOAD_THRESHOLD_PX) {
        triggerLoadOlder();
      }
      if (distanceFromBottom <= TOP_AUTOLOAD_THRESHOLD_PX) {
        triggerLoadNewer();
      }
      return;
    }

    // Ignore scroll events triggered by our own programmatic scrollToBottom / prepend-anchoring / restore
    // or layout growth while scrollTop has not moved away from our programmatic anchor.
    if ((!hasUserScrolledRef.current || isProgrammaticScrollRef.current) && matchesProgrammaticTop) {
      if (isAtBottomRef.current && !nearBottom) {
        scrollToBottom('auto');
      }
      return;
    }

    // User moved scrollTop away from our programmatic anchor (e.g. scrollbar drag or gesture).
    pendingRestoreScrollRef.current = null;
    hasUserScrolledRef.current = true;
    isProgrammaticScrollRef.current = false;
    isAtBottomRef.current = nearBottom;
    const awayFromBottom = distanceFromBottom > AWAY_FROM_BOTTOM_THRESHOLD_PX;
    setIsAwayFromBottom(awayFromBottom);
    if (nearBottom) {
      savedReadingScrollByChannelRef.current.delete(activeChannelId);
      hasUserScrolledRef.current = false;
      setPendingNewCount(0);
      maybeMarkLatestRead();
    } else {
      savedReadingScrollByChannelRef.current.set(activeChannelId, {
        scrollTop: el.scrollTop,
        isAway: awayFromBottom,
      });
    }
    if (hasUserScrolledRef.current && el.scrollTop <= TOP_AUTOLOAD_THRESHOLD_PX) {
      triggerLoadOlder();
    }
  }, [activeChannelId, effectiveActive, isHistoryBrowseMode, maybeMarkLatestRead, scrollToBottom, triggerLoadNewer, triggerLoadOlder]);

  const snapToBottomAfterSend = useCallback(() => {
    savedReadingScrollByChannelRef.current.delete(activeChannelId);
    pendingRestoreScrollRef.current = null;
    isAtBottomRef.current = true;
    scrollToBottom();
  }, [activeChannelId, scrollToBottom]);

  return {
    scrollContainerRef,
    messageListInnerRef,
    topSentinelRef,
    isAwayFromBottom,
    pendingNewCount,
    scrollToBottom,
    snapToBottomAfterSend,
    resetScrollOnChannelSwitch,
    handleJumpToBottom,
    markUserScrollIntent,
    handleMessageListPointerDown,
    handleMessageListKeyDown,
    handleScroll,
  };
}

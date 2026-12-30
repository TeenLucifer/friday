/**
 * Exact-displacement programmatic scroll tracker.
 *
 * Replaces fragile `requestAnimationFrame` boolean flags and hardcoded smooth-scroll timeouts
 * (e.g. `450ms`) with deterministic displacement matching:
 * - Instant programmatic writes record their post-write `scrollTop` + clamped target and are
 *   consumed when the matching `scroll` event arrives (any non-matching scroll is immediately
 *   recognized as user scroll — zero upward-scroll yank-back).
 * - Smooth programmatic scrolls track monotonic progression toward `targetTop` (dynamically
 *   tracking `maxScrollTop` when `anchorBottom` is true) until target arrival or user reversal
 *   — zero timeout race and zero bottom detachment on long smooth scrolls.
 */

export type ProgrammaticScrollSource = 'instant' | 'smooth';

export type ScrollMetrics = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

export type InstantScrollMarkInput = ScrollMetrics & {
  targetTop: number;
  anchorBottom?: boolean;
};

export type SmoothScrollMarkInput = ScrollMetrics & {
  startTop: number;
  targetTop: number;
  anchorBottom?: boolean;
};

export type ScrollClassification =
  | { kind: 'programmatic'; source: ProgrammaticScrollSource; completed: boolean }
  | { kind: 'user'; interruptedSmooth: boolean };

export type ProgrammaticScrollTrackerOptions = {
  /** Pixel tolerance for instant mark match and smooth target arrival (default 2px). */
  tolerancePx?: number;
  /** Pixel tolerance when deciding a smooth `anchorBottom` scroll reached the bottom (default 48px). */
  bottomReachTolerancePx?: number;
  /** Pixel delta in the opposite direction that immediately aborts a smooth scroll as user intent (default 2px). */
  reversalTolerancePx?: number;
  /** Bounded instant-mark queue size so silent environments never leak memory (default 16). */
  maxInstantMarks?: number;
};

type InstantMark = {
  writtenTop: number;
  targetTop: number;
  anchorBottom: boolean;
};

type SmoothMark = {
  startTop: number;
  targetTop: number;
  anchorBottom: boolean;
  lastObservedTop: number;
  direction: -1 | 0 | 1;
};

export type ProgrammaticScrollTracker = {
  recordInstant: (input: InstantScrollMarkInput) => void;
  recordSmooth: (input: SmoothScrollMarkInput) => void;
  updateSmoothTarget: (metrics: ScrollMetrics, targetTop: number) => void;
  classifyScroll: (metrics: ScrollMetrics) => ScrollClassification;
  cancelAll: () => void;
  hasPendingMarks: () => boolean;
  hasActiveSmoothMark: () => boolean;
  getPendingInstantCount: () => number;
};

function computeMaxScrollTop(metrics: Pick<ScrollMetrics, 'scrollHeight' | 'clientHeight'>): number {
  return Math.max(0, metrics.scrollHeight - metrics.clientHeight);
}

function clampTarget(targetTop: number, maxScrollTop: number): number {
  return Math.max(0, Math.min(targetTop, maxScrollTop));
}

export function createProgrammaticScrollTracker(
  options: ProgrammaticScrollTrackerOptions = {},
): ProgrammaticScrollTracker {
  const tolerancePx = options.tolerancePx ?? 2;
  const bottomReachTolerancePx = options.bottomReachTolerancePx ?? 48;
  const reversalTolerancePx = options.reversalTolerancePx ?? 2;
  const maxInstantMarks = options.maxInstantMarks ?? 16;

  let instantMarks: InstantMark[] = [];
  let smoothMark: SmoothMark | null = null;

  function recordInstant(input: InstantScrollMarkInput): void {
    // An explicit instant write supersedes any in-flight smooth animation.
    smoothMark = null;

    const mark: InstantMark = {
      writtenTop: input.scrollTop,
      targetTop: input.targetTop,
      anchorBottom: Boolean(input.anchorBottom),
    };

    const last = instantMarks[instantMarks.length - 1];
    if (
      last
      && Math.abs(last.writtenTop - mark.writtenTop) <= 0.5
      && Math.abs(last.targetTop - mark.targetTop) <= 0.5
      && last.anchorBottom === mark.anchorBottom
    ) {
      instantMarks[instantMarks.length - 1] = mark;
      return;
    }

    instantMarks.push(mark);
    if (instantMarks.length > maxInstantMarks) {
      instantMarks = instantMarks.slice(instantMarks.length - maxInstantMarks);
    }
  }

  function recordSmooth(input: SmoothScrollMarkInput): void {
    instantMarks = [];
    const maxScrollTop = computeMaxScrollTop(input);
    const anchorBottom = Boolean(input.anchorBottom);
    const effectiveTarget = anchorBottom
      ? maxScrollTop
      : clampTarget(input.targetTop, maxScrollTop);

    const delta = effectiveTarget - input.startTop;
    const reachedAlready =
      Math.abs(input.scrollTop - effectiveTarget) <= tolerancePx
      || (anchorBottom && maxScrollTop - input.scrollTop <= bottomReachTolerancePx);

    if (reachedAlready) {
      // Already at target (or smooth scroll jumped synchronously, e.g. in jsdom mocks).
      recordInstant({
        scrollTop: input.scrollTop,
        scrollHeight: input.scrollHeight,
        clientHeight: input.clientHeight,
        targetTop: input.targetTop,
        anchorBottom,
      });
      return;
    }

    const direction: -1 | 0 | 1 = delta > 0 ? 1 : delta < 0 ? -1 : 0;
    smoothMark = {
      startTop: input.startTop,
      targetTop: input.targetTop,
      anchorBottom,
      lastObservedTop: input.scrollTop,
      direction,
    };
  }

  function updateSmoothTarget(metrics: ScrollMetrics, targetTop: number): void {
    if (!smoothMark) return;
    const maxScrollTop = computeMaxScrollTop(metrics);
    smoothMark.targetTop = targetTop;
    const effectiveTarget = smoothMark.anchorBottom
      ? maxScrollTop
      : clampTarget(targetTop, maxScrollTop);
    const delta = effectiveTarget - metrics.scrollTop;
    smoothMark.direction = delta > tolerancePx ? 1 : delta < -tolerancePx ? -1 : 0;
  }

  function classifyScroll(metrics: ScrollMetrics): ScrollClassification {
    const maxScrollTop = computeMaxScrollTop(metrics);
    const current = metrics.scrollTop;

    if (smoothMark) {
      const active = smoothMark;
      const effectiveTarget = active.anchorBottom
        ? maxScrollTop
        : clampTarget(active.targetTop, maxScrollTop);

      const deltaFromPrev = current - active.lastObservedTop;
      const reversedDown =
        active.direction > 0
        && (deltaFromPrev < -reversalTolerancePx || current < active.startTop - reversalTolerancePx);
      const reversedUp =
        active.direction < 0
        && (deltaFromPrev > reversalTolerancePx || current > active.startTop + reversalTolerancePx);

      if (reversedDown || reversedUp) {
        smoothMark = null;
        instantMarks = [];
        return { kind: 'user', interruptedSmooth: true };
      }

      const reachedTarget =
        Math.abs(current - effectiveTarget) <= tolerancePx
        || (active.anchorBottom && maxScrollTop - current <= bottomReachTolerancePx);

      if (reachedTarget) {
        smoothMark = null;
        return { kind: 'programmatic', source: 'smooth', completed: true };
      }

      // Still progressing monotonically (or paused on an identical frame) toward target.
      if (active.direction > 0) {
        active.lastObservedTop = Math.max(active.lastObservedTop, current);
      } else if (active.direction < 0) {
        active.lastObservedTop = Math.min(active.lastObservedTop, current);
      } else {
        active.lastObservedTop = current;
      }

      return { kind: 'programmatic', source: 'smooth', completed: false };
    }

    if (instantMarks.length > 0) {
      // Match newest first so coalesced scroll events consume all superseded earlier marks.
      for (let idx = instantMarks.length - 1; idx >= 0; idx -= 1) {
        const mark = instantMarks[idx];
        const effectiveTarget = mark.anchorBottom
          ? maxScrollTop
          : clampTarget(mark.targetTop, maxScrollTop);

        const matchesWritten = Math.abs(current - mark.writtenTop) <= tolerancePx;
        const matchesClamped = Math.abs(current - effectiveTarget) <= tolerancePx;
        const matchesRawTarget = Math.abs(current - mark.targetTop) <= tolerancePx;
        const matchesAnchoredBottom = mark.anchorBottom && maxScrollTop - current <= tolerancePx;

        if (matchesWritten || matchesClamped || matchesRawTarget || matchesAnchoredBottom) {
          instantMarks = instantMarks.slice(idx + 1);
          return { kind: 'programmatic', source: 'instant', completed: true };
        }
      }

      // Observed scrollTop does not match any pending programmatic mark -> genuine user scroll.
      instantMarks = [];
    }

    return { kind: 'user', interruptedSmooth: false };
  }

  function cancelAll(): void {
    instantMarks = [];
    smoothMark = null;
  }

  function hasPendingMarks(): boolean {
    return smoothMark !== null || instantMarks.length > 0;
  }

  function hasActiveSmoothMark(): boolean {
    return smoothMark !== null;
  }

  function getPendingInstantCount(): number {
    return instantMarks.length;
  }

  return {
    recordInstant,
    recordSmooth,
    updateSmoothTarget,
    classifyScroll,
    cancelAll,
    hasPendingMarks,
    hasActiveSmoothMark,
    getPendingInstantCount,
  };
}

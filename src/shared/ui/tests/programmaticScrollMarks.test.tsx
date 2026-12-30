import { useCallback, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { createProgrammaticScrollTracker } from '@/shared/ui';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('createProgrammaticScrollTracker', () => {
  test('consumes exact instant marks and immediately detects upward user scroll without rAF races', () => {
    const tracker = createProgrammaticScrollTracker({ tolerancePx: 2 });

    // Programmatic snap to bottom (scrollHeight=2000, clientHeight=400 -> clamped 1600).
    tracker.recordInstant({
      scrollTop: 1600,
      scrollHeight: 2000,
      clientHeight: 400,
      targetTop: 2000,
      anchorBottom: true,
    });
    expect(tracker.hasPendingMarks()).toBe(true);
    expect(tracker.getPendingInstantCount()).toBe(1);

    // Matching scroll event consumes the mark.
    expect(
      tracker.classifyScroll({ scrollTop: 1600, scrollHeight: 2000, clientHeight: 400 }),
    ).toEqual({ kind: 'programmatic', source: 'instant', completed: true });
    expect(tracker.hasPendingMarks()).toBe(false);

    // Programmatic snap followed immediately (same frame!) by user scrolling UP to 1350 -> classified as user!
    tracker.recordInstant({
      scrollTop: 1600,
      scrollHeight: 2000,
      clientHeight: 400,
      targetTop: 2000,
      anchorBottom: true,
    });
    expect(
      tracker.classifyScroll({ scrollTop: 1350, scrollHeight: 2000, clientHeight: 400 }),
    ).toEqual({ kind: 'user', interruptedSmooth: false });
    expect(tracker.hasPendingMarks()).toBe(false);
  });

  test('coalesces rapid consecutive instant writes and bounds queue size', () => {
    const tracker = createProgrammaticScrollTracker({ tolerancePx: 2, maxInstantMarks: 4 });
    for (let i = 1; i <= 6; i += 1) {
      tracker.recordInstant({
        scrollTop: i * 100,
        scrollHeight: 2000,
        clientHeight: 400,
        targetTop: i * 100,
        anchorBottom: false,
      });
    }
    expect(tracker.getPendingInstantCount()).toBe(4);

    // Coalesced final scroll event at 600 consumes all earlier marks cleanly.
    expect(
      tracker.classifyScroll({ scrollTop: 600, scrollHeight: 2000, clientHeight: 400 }),
    ).toEqual({ kind: 'programmatic', source: 'instant', completed: true });
    expect(tracker.hasPendingMarks()).toBe(false);
  });

  test('tracks arbitrarily long smooth scrolls monotonically without any 450ms timeout and cancels immediately on user upward reversal', () => {
    const tracker = createProgrammaticScrollTracker({
      tolerancePx: 2,
      bottomReachTolerancePx: 48,
      reversalTolerancePx: 2,
    });

    // Long 20,000px smooth scroll over 40 animation frames (well beyond old 450ms timer).
    tracker.recordSmooth({
      startTop: 0,
      scrollTop: 0,
      scrollHeight: 20_400,
      clientHeight: 400,
      targetTop: 20_400,
      anchorBottom: true,
    });
    expect(tracker.hasActiveSmoothMark()).toBe(true);

    for (let step = 500; step < 19_950; step += 500) {
      expect(
        tracker.classifyScroll({ scrollTop: step, scrollHeight: 20_400, clientHeight: 400 }),
      ).toEqual({ kind: 'programmatic', source: 'smooth', completed: false });
    }

    // Dynamic layout growth during anchored smooth scroll adjusts target smoothly without detaching.
    tracker.updateSmoothTarget({ scrollTop: 19_500, scrollHeight: 21_400, clientHeight: 400 }, 21_400);
    expect(
      tracker.classifyScroll({ scrollTop: 20_300, scrollHeight: 21_400, clientHeight: 400 }),
    ).toEqual({ kind: 'programmatic', source: 'smooth', completed: false });

    // Arrival within bottom tolerance completes the smooth mark cleanly.
    expect(
      tracker.classifyScroll({ scrollTop: 20_980, scrollHeight: 21_400, clientHeight: 400 }),
    ).toEqual({ kind: 'programmatic', source: 'smooth', completed: true });
    expect(tracker.hasActiveSmoothMark()).toBe(false);

    // Start another smooth scroll and have the user reverse upward mid-flight!
    tracker.recordSmooth({
      startTop: 1000,
      scrollTop: 1000,
      scrollHeight: 10_400,
      clientHeight: 400,
      targetTop: 10_400,
      anchorBottom: true,
    });
    expect(
      tracker.classifyScroll({ scrollTop: 2400, scrollHeight: 10_400, clientHeight: 400 }),
    ).toEqual({ kind: 'programmatic', source: 'smooth', completed: false });

    // User scrolls UP by 30px -> immediately interrupts smooth scroll as user intent!
    expect(
      tracker.classifyScroll({ scrollTop: 2370, scrollHeight: 10_400, clientHeight: 400 }),
    ).toEqual({ kind: 'user', interruptedSmooth: true });
    expect(tracker.hasActiveSmoothMark()).toBe(false);
  });

  test('synchronous smooth jump (e.g. instant scrollTo fallback) downgrades cleanly to an instant mark', () => {
    const tracker = createProgrammaticScrollTracker({ tolerancePx: 2, bottomReachTolerancePx: 48 });
    tracker.recordSmooth({
      startTop: 200,
      scrollTop: 1600,
      scrollHeight: 2000,
      clientHeight: 400,
      targetTop: 2000,
      anchorBottom: true,
    });
    expect(tracker.hasActiveSmoothMark()).toBe(false);
    expect(tracker.getPendingInstantCount()).toBe(1);
    expect(
      tracker.classifyScroll({ scrollTop: 1600, scrollHeight: 2000, clientHeight: 400 }),
    ).toEqual({ kind: 'programmatic', source: 'instant', completed: true });
  });
});

describe('DOM scroll container integration with createProgrammaticScrollTracker', () => {
  function ScrollBoxHarness() {
    const boxRef = useRef<HTMLDivElement | null>(null);
    const trackerRef = useRef(
      createProgrammaticScrollTracker({
        tolerancePx: 2,
        bottomReachTolerancePx: 48,
        reversalTolerancePx: 2,
      }),
    );
    const [anchored, setAnchored] = useState(true);
    const [lastKind, setLastKind] = useState<string>('init');

    const snapBottom = useCallback(() => {
      const el = boxRef.current;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
      trackerRef.current.recordInstant({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        targetTop: el.scrollHeight,
        anchorBottom: true,
      });
      setAnchored(true);
    }, []);

    const smoothBottom = useCallback(() => {
      const el = boxRef.current;
      if (!el) return;
      const startTop = el.scrollTop;
      el.scrollTo?.({ top: el.scrollHeight, behavior: 'smooth' });
      trackerRef.current.recordSmooth({
        startTop,
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        targetTop: el.scrollHeight,
        anchorBottom: true,
      });
      setAnchored(true);
    }, []);

    const handleScroll = useCallback(() => {
      const el = boxRef.current;
      if (!el) return;
      const result = trackerRef.current.classifyScroll({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      });
      setLastKind(
        result.kind === 'programmatic'
          ? `programmatic:${result.source}:${result.completed ? 'done' : 'moving'}`
          : `user:${result.interruptedSmooth ? 'interrupted' : 'direct'}`,
      );
      if (result.kind === 'user') {
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
        setAnchored(dist <= 48);
      } else if (result.source === 'smooth' && result.completed) {
        setAnchored(true);
      }
    }, []);

    return (
      <div>
        <div ref={boxRef} data-testid="box" onScroll={handleScroll} />
        <div data-testid="anchored">{anchored ? 'yes' : 'no'}</div>
        <div data-testid="last-kind">{lastKind}</div>
        <button type="button" data-testid="snap-btn" onClick={snapBottom}>Snap</button>
        <button type="button" data-testid="smooth-btn" onClick={smoothBottom}>Smooth</button>
      </div>
    );
  }

  test('zero yank-back on immediate upward scroll and zero detachment during long smooth scroll', () => {
    render(<ScrollBoxHarness />);
    const box = screen.getByTestId('box') as HTMLDivElement;
    Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 5400 });
    box.scrollTo = vi.fn();

    // Snap to bottom -> immediate upward scroll (no rAF wait) is classified as user!
    fireEvent.click(screen.getByTestId('snap-btn'));
    expect(box.scrollTop).toBe(5400);

    act(() => {
      box.scrollTop = 1000;
      fireEvent.scroll(box);
    });
    expect(screen.getByTestId('anchored').textContent).toBe('no');
    expect(screen.getByTestId('last-kind').textContent).toBe('user:direct');

    // Start smooth scroll from 1000 -> monotonic frames stay anchored -> upward reversal detaches immediately.
    fireEvent.click(screen.getByTestId('smooth-btn'));
    expect(screen.getByTestId('anchored').textContent).toBe('yes');

    for (const pos of [2000, 3200, 4400]) {
      box.scrollTop = pos;
      fireEvent.scroll(box);
      expect(screen.getByTestId('anchored').textContent).toBe('yes');
      expect(screen.getByTestId('last-kind').textContent).toBe('programmatic:smooth:moving');
    }

    // Reversal mid-flight -> user takes over immediately.
    box.scrollTop = 4100;
    fireEvent.scroll(box);
    expect(screen.getByTestId('anchored').textContent).toBe('no');
    expect(screen.getByTestId('last-kind').textContent).toBe('user:interrupted');
  });
});

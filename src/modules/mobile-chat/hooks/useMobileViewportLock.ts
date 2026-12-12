import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

const KEYBOARD_OPEN_DELTA_PX = 100;

const SAFE_BOTTOM_RESTING = 'max(10px, env(safe-area-inset-bottom))';

export type MobileViewportLockState = {
  /** Fixed root container style: full-bleed (`top/right/bottom/left: 0; height: auto`) at rest, synced to `visualViewport` only while keyboard is open. */
  containerStyle: CSSProperties;
  /** True when the virtual keyboard shrinks `visualViewport.height` by more than 100px vs `window.innerHeight`. */
  keyboardOpen: boolean;
  /** Latest measured visual viewport height in CSS px (null when `window.visualViewport` is unavailable). */
  viewportHeight: number | null;
  /** Latest measured visual viewport `offsetTop` in CSS px (prevents iOS Safari from pushing the header off-screen). */
  viewportOffsetTop: number;
};

type VisualViewportMetrics = {
  top: number;
  height: number | null;
  keyboardOpen: boolean;
};

function readVisualViewportMetrics(): VisualViewportMetrics {
  if (typeof window === 'undefined') {
    return { top: 0, height: null, keyboardOpen: false };
  }
  const vv = window.visualViewport;
  if (!vv) {
    return { top: 0, height: null, keyboardOpen: false };
  }
  const height = Math.max(0, Math.round(vv.height));
  const top = Math.max(0, Math.round(vv.offsetTop));
  const keyboardOpen = window.innerHeight - vv.height > KEYBOARD_OPEN_DELTA_PX;
  return { top, height, keyboardOpen };
}

/**
 * Locks `html, body` against background rubber-band scroll-through on mobile Web / iOS PWA
 * and synchronizes the root fixed shell's `top` & `height` via `requestAnimationFrame` on both
 * `visualViewport.resize` and `visualViewport.scroll`, zeroing bottom safe-area inset while the keyboard is open.
 */
export function useMobileViewportLock(): MobileViewportLockState {
  const [metrics, setMetrics] = useState<VisualViewportMetrics>(readVisualViewportMetrics);
  const rafIdRef = useRef<number | null>(null);

  // Lock document/body scroll-through while the mobile shell is mounted.
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const html = document.documentElement;
    const body = document.body;

    const prevHtmlOverflow = html.style.overflow;
    const prevHtmlOverscroll = html.style.overscrollBehavior;
    const prevBodyOverflow = body.style.overflow;
    const prevBodyOverscroll = body.style.overscrollBehavior;

    html.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.overflow = 'hidden';
    body.style.overscrollBehavior = 'none';

    return () => {
      html.style.overflow = prevHtmlOverflow;
      html.style.overscrollBehavior = prevHtmlOverscroll;
      body.style.overflow = prevBodyOverflow;
      body.style.overscrollBehavior = prevBodyOverscroll;
    };
  }, []);

  // Sync visualViewport height + offsetTop via rAF on resize & scroll.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const applyNow = () => {
      rafIdRef.current = null;
      const next = readVisualViewportMetrics();
      setMetrics((prev) =>
        prev.top === next.top && prev.height === next.height && prev.keyboardOpen === next.keyboardOpen
          ? prev
          : next,
      );
    };

    const scheduleSync = () => {
      if (rafIdRef.current !== null) return;
      if (typeof window.requestAnimationFrame === 'function') {
        rafIdRef.current = window.requestAnimationFrame(applyNow);
      } else {
        applyNow();
      }
    };

    applyNow();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', scheduleSync);
    vv?.addEventListener('scroll', scheduleSync);
    window.addEventListener('resize', scheduleSync);
    window.addEventListener('orientationchange', scheduleSync);

    return () => {
      if (rafIdRef.current !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      vv?.removeEventListener('resize', scheduleSync);
      vv?.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener('orientationchange', scheduleSync);
    };
  }, []);

  // Expose keyboard & safe-area CSS custom properties for nested mobile views (e.g. MobileComposer).
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const root = document.documentElement;
    root.style.setProperty('--friday-mobile-keyboard-open', metrics.keyboardOpen ? '1' : '0');
    root.style.setProperty(
      '--friday-mobile-safe-bottom',
      metrics.keyboardOpen ? '0px' : SAFE_BOTTOM_RESTING,
    );
    return () => {
      root.style.removeProperty('--friday-mobile-keyboard-open');
      root.style.removeProperty('--friday-mobile-safe-bottom');
    };
  }, [metrics.keyboardOpen]);

  const containerStyle = useMemo<CSSProperties>(() => {
    if (metrics.keyboardOpen) {
      const openStyle: CSSProperties & Record<string, string | number> = {
        position: 'fixed',
        left: 0,
        right: 0,
        top: `${metrics.top}px`,
        bottom: 'auto',
        height: metrics.height !== null ? `${metrics.height}px` : '100dvh',
        '--friday-mobile-safe-bottom': '0px',
        '--friday-mobile-keyboard-open': '1',
      };
      return openStyle;
    }

    // At rest (keyboard closed), anchor all four edges with `height: auto` so iOS standalone PWA
    // extends cleanly behind the home indicator without locking to a shorter visualViewport height.
    const restingStyle: CSSProperties & Record<string, string | number> = {
      position: 'fixed',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      height: 'auto',
      '--friday-mobile-safe-bottom': SAFE_BOTTOM_RESTING,
      '--friday-mobile-keyboard-open': '0',
    };
    return restingStyle;
  }, [metrics.height, metrics.keyboardOpen, metrics.top]);

  return {
    containerStyle,
    keyboardOpen: metrics.keyboardOpen,
    viewportHeight: metrics.height,
    viewportOffsetTop: metrics.top,
  };
}

import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

const KEYBOARD_OPEN_DELTA_PX = 100;
const STANDALONE_SHORTFALL_MIN_PX = 20;
const STANDALONE_SHORTFALL_MAX_PX = 80;
const KEYBOARD_RESET_DELAYS_MS = [80, 260] as const;
const FOCUSIN_OPEN_GUARD_MS = 250;

const SAFE_BOTTOM_RESTING = 'max(10px, env(safe-area-inset-bottom))';

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function hasDocumentScrollOffset(): boolean {
  if (typeof window === 'undefined') return false;
  const scrollY = Number(window.scrollY || window.pageYOffset || 0);
  const scrollX = Number(window.scrollX || window.pageXOffset || 0);
  const docTop = typeof document !== 'undefined' ? Number(document.documentElement?.scrollTop || 0) : 0;
  const bodyTop = typeof document !== 'undefined' ? Number(document.body?.scrollTop || 0) : 0;
  const vvTop = Number(window.visualViewport?.offsetTop || 0);
  return scrollY > 0 || scrollX > 0 || docTop > 0 || bodyTop > 0 || vvTop > 0;
}

/**
 * Resets only the root document scroll offset back to `(0, 0)` after iOS WebKit keyboard push.
 * Deliberately never touches inner message-list scroll containers or active draft state.
 */
function resetDocumentScrollToTop(): void {
  if (typeof window === 'undefined') return;
  try {
    if (typeof window.scrollTo === 'function') {
      window.scrollTo(0, 0);
    }
  } catch {
    // Ignore jsdom / restricted environment scrollTo errors.
  }
  if (typeof document !== 'undefined') {
    if (document.documentElement && document.documentElement.scrollTop !== 0) {
      document.documentElement.scrollTop = 0;
    }
    if (document.body && document.body.scrollTop !== 0) {
      document.body.scrollTop = 0;
    }
  }
}

export type MobileViewportLockState = {
  /** Fixed root container style: full-bleed at rest (compensating for iOS Standalone PWA short-ICB bug), synced to `visualViewport` while keyboard is open. */
  containerStyle: CSSProperties;
  /** True when the virtual keyboard shrinks `visualViewport.height` by more than 100px vs `window.innerHeight`. */
  keyboardOpen: boolean;
  /** True when running inside an installed standalone PWA (`display-mode: standalone` or iOS `navigator.standalone`). */
  isStandalonePwa: boolean;
  /** Latest measured visual viewport height in CSS px (null when `window.visualViewport` is unavailable). */
  viewportHeight: number | null;
  /** Latest measured visual viewport `offsetTop` in CSS px (prevents iOS Safari from pushing the header off-screen). */
  viewportOffsetTop: number;
};

type VisualViewportMetrics = {
  top: number;
  height: number | null;
  keyboardOpen: boolean;
  isStandalonePwa: boolean;
  standaloneFullHeight: number | null;
};

function detectStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  try {
    return Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches);
  } catch {
    return false;
  }
}

/**
 * On iOS Standalone PWA (`viewport-fit=cover` + `black-translucent`), WebKit often sets the
 * initial containing block (`window.innerHeight` and `position: fixed; bottom: 0`) to
 * `screen.height - safe-area-inset-top` (~54-59pt shorter than the physical screen), leaving
 * an empty band beneath the Home Indicator. Detect that exact status-bar shortfall and return
 * the full physical viewport height in CSS px so the fixed shell covers 100% of the screen.
 */
function resolveStandaloneFullHeight(isStandalonePwa: boolean, keyboardOpen: boolean): number | null {
  if (!isStandalonePwa || keyboardOpen || typeof window === 'undefined' || !window.screen) {
    return null;
  }
  const sw = Number(window.screen.width) || 0;
  const sh = Number(window.screen.height) || 0;
  if (sw <= 0 || sh <= 0) return null;
  const isLandscape = window.innerWidth > window.innerHeight;
  const physicalWidth = Math.round(isLandscape ? Math.max(sw, sh) : Math.min(sw, sh));
  const physicalHeight = Math.round(isLandscape ? Math.min(sw, sh) : Math.max(sw, sh));
  // Guard against narrow desktop standalone PWA windows and iPad Split View / Stage Manager:
  // only compensate for iOS short-ICB when the standalone window fills the full physical screen width.
  if (Math.abs(Math.round(window.innerWidth) - physicalWidth) > 2) {
    return null;
  }
  const innerH = Math.round(window.innerHeight);
  const docClientH = typeof document !== 'undefined' ? Math.round(document.documentElement?.clientHeight || 0) : 0;
  const effectiveLayoutHeight = docClientH > 0 && docClientH < innerH ? docClientH : innerH;
  const shortfall = physicalHeight - effectiveLayoutHeight;
  if (shortfall >= STANDALONE_SHORTFALL_MIN_PX && shortfall <= STANDALONE_SHORTFALL_MAX_PX) {
    return physicalHeight;
  }
  return null;
}

function readVisualViewportMetrics(): VisualViewportMetrics {
  if (typeof window === 'undefined') {
    return {
      top: 0,
      height: null,
      keyboardOpen: false,
      isStandalonePwa: false,
      standaloneFullHeight: null,
    };
  }
  const isStandalonePwa = detectStandalonePwa();
  const vv = window.visualViewport;
  if (!vv) {
    return {
      top: 0,
      height: null,
      keyboardOpen: false,
      isStandalonePwa,
      standaloneFullHeight: resolveStandaloneFullHeight(isStandalonePwa, false),
    };
  }
  const height = Math.max(0, Math.round(vv.height));
  const top = Math.max(0, Math.round(vv.offsetTop));
  const keyboardOpen = window.innerHeight - vv.height > KEYBOARD_OPEN_DELTA_PX;
  const standaloneFullHeight = resolveStandaloneFullHeight(isStandalonePwa, keyboardOpen);
  return { top, height, keyboardOpen, isStandalonePwa, standaloneFullHeight };
}

/**
 * Locks `html, body` against background rubber-band scroll-through on mobile Web / iOS PWA,
 * aligns document root canvas colors to the mobile shell, compensates for the iOS Standalone PWA
 * short-ICB bottom gap, and synchronizes the root fixed shell's `top` & `height` via
 * `requestAnimationFrame` on both `visualViewport.resize` and `visualViewport.scroll`.
 */
export function useMobileViewportLock(): MobileViewportLockState {
  const [metrics, setMetrics] = useState<VisualViewportMetrics>(readVisualViewportMetrics);
  const rafIdRef = useRef<number | null>(null);
  const resetRafIdRef = useRef<number | null>(null);
  const resetTimersRef = useRef<number[]>([]);
  const pendingUnconditionalResetRef = useRef<boolean>(false);
  const lastEditableFocusInAtRef = useRef<number>(0);
  const prevKeyboardOpenRef = useRef<boolean>(metrics.keyboardOpen);

  // Lock document/body scroll-through and apply seamless mobile canvas class while mounted.
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const html = document.documentElement;
    const body = document.body;

    const prevHtmlOverflow = html.style.overflow;
    const prevHtmlOverscroll = html.style.overscrollBehavior;
    const prevBodyOverflow = body.style.overflow;
    const prevBodyOverscroll = body.style.overscrollBehavior;

    html.classList.add('friday-mobile-shell');
    html.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.overflow = 'hidden';
    body.style.overscrollBehavior = 'none';

    return () => {
      html.classList.remove('friday-mobile-shell');
      html.style.overflow = prevHtmlOverflow;
      html.style.overscrollBehavior = prevHtmlOverscroll;
      body.style.overflow = prevBodyOverflow;
      body.style.overscrollBehavior = prevBodyOverscroll;
    };
  }, []);

  // Extend html min-height when iOS Standalone PWA has a short layout viewport so backing canvas fills edge-to-edge.
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const html = document.documentElement;
    const prevMinHeight = html.style.minHeight;
    if (metrics.standaloneFullHeight !== null) {
      html.style.minHeight = `${metrics.standaloneFullHeight}px`;
    }
    return () => {
      html.style.minHeight = prevMinHeight;
    };
  }, [metrics.standaloneFullHeight]);

  // Sync visualViewport height + offsetTop via rAF on resize & scroll, and reset any residual
  // iOS WebKit root document scroll offset once the virtual keyboard closes or an input blurs.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const clearPendingResets = () => {
      if (resetRafIdRef.current !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(resetRafIdRef.current);
        resetRafIdRef.current = null;
      }
      if (resetTimersRef.current.length > 0) {
        for (const id of resetTimersRef.current) {
          window.clearTimeout(id);
        }
        resetTimersRef.current = [];
      }
      pendingUnconditionalResetRef.current = false;
    };

    const isInFreshFocusInGuard = () =>
      isEditableElement(document.activeElement)
      && Date.now() - lastEditableFocusInAtRef.current < FOCUSIN_OPEN_GUARD_MS;

    const commitMetrics = (next: VisualViewportMetrics) => {
      setMetrics((prev) =>
        prev.top === next.top
        && prev.height === next.height
        && prev.keyboardOpen === next.keyboardOpen
        && prev.isStandalonePwa === next.isStandalonePwa
        && prev.standaloneFullHeight === next.standaloneFullHeight
          ? prev
          : next,
      );
    };

    const runRestingScrollReset = (forceReset: boolean, skipIfEditableFocused = false) => {
      const latest = readVisualViewportMetrics();
      if (latest.keyboardOpen) {
        clearPendingResets();
        commitMetrics(latest);
        return;
      }
      if (skipIfEditableFocused && isEditableElement(document.activeElement)) {
        commitMetrics(latest);
        return;
      }
      if (forceReset || hasDocumentScrollOffset()) {
        resetDocumentScrollToTop();
      }
      commitMetrics(readVisualViewportMetrics());
    };

    const scheduleRestingScrollReset = (forceReset: boolean, skipIfEditableFocused = false) => {
      // Never let a weaker focus-guarded schedule cancel an active unconditional keyboard-close recovery window.
      if (skipIfEditableFocused && pendingUnconditionalResetRef.current) {
        return;
      }
      const isUnconditional = !skipIfEditableFocused;
      clearPendingResets();
      pendingUnconditionalResetRef.current = isUnconditional;
      if (isUnconditional) {
        runRestingScrollReset(forceReset, false);
      }
      if (typeof window.requestAnimationFrame === 'function') {
        resetRafIdRef.current = window.requestAnimationFrame(() => {
          resetRafIdRef.current = null;
          runRestingScrollReset(forceReset, skipIfEditableFocused);
        });
      }
      for (const delayMs of KEYBOARD_RESET_DELAYS_MS) {
        const timerId = window.setTimeout(() => {
          resetTimersRef.current = resetTimersRef.current.filter((id) => id !== timerId);
          runRestingScrollReset(forceReset, skipIfEditableFocused);
          if (resetTimersRef.current.length === 0 && resetRafIdRef.current === null) {
            pendingUnconditionalResetRef.current = false;
          }
        }, delayMs);
        resetTimersRef.current.push(timerId);
      }
    };

    const applyNow = () => {
      rafIdRef.current = null;
      const next = readVisualViewportMetrics();
      const wasKeyboardOpen = prevKeyboardOpenRef.current;
      prevKeyboardOpenRef.current = next.keyboardOpen;

      if (next.keyboardOpen) {
        clearPendingResets();
        commitMetrics(next);
        return;
      }

      if (wasKeyboardOpen) {
        // Keyboard transitioned true -> false (works even when the input retains focus).
        scheduleRestingScrollReset(true, false);
        return;
      }

      if (hasDocumentScrollOffset()) {
        // Inside post-close recovery (or once past the brief focusin opening guard), unconditionally snap residual offset back to 0.
        const guardFreshFocusIn = !pendingUnconditionalResetRef.current && isInFreshFocusInGuard();
        scheduleRestingScrollReset(true, guardFreshFocusIn);
        return;
      }

      commitMetrics(next);
    };

    const scheduleSync = () => {
      if (rafIdRef.current !== null) return;
      if (typeof window.requestAnimationFrame === 'function') {
        rafIdRef.current = window.requestAnimationFrame(applyNow);
      } else {
        applyNow();
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (!isEditableElement(event.target)) return;
      lastEditableFocusInAtRef.current = Date.now();
    };

    const handleFocusOut = (event: FocusEvent) => {
      if (!isEditableElement(event.target)) return;
      // Defer past focus transfer so switching between two inputs doesn't fight an active keyboard.
      scheduleRestingScrollReset(true, true);
    };

    const handleWindowScroll = () => {
      if (prevKeyboardOpenRef.current) return;
      if (!hasDocumentScrollOffset()) return;
      const guardFreshFocusIn = !pendingUnconditionalResetRef.current && isInFreshFocusInGuard();
      scheduleRestingScrollReset(true, guardFreshFocusIn);
    };

    applyNow();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', scheduleSync);
    vv?.addEventListener('scroll', scheduleSync);
    window.addEventListener('resize', scheduleSync);
    window.addEventListener('orientationchange', scheduleSync);
    window.addEventListener('scroll', handleWindowScroll, { passive: true });
    document.addEventListener('focusin', handleFocusIn, true);
    document.addEventListener('focusout', handleFocusOut, true);

    return () => {
      if (rafIdRef.current !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      clearPendingResets();
      vv?.removeEventListener('resize', scheduleSync);
      vv?.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener('orientationchange', scheduleSync);
      window.removeEventListener('scroll', handleWindowScroll);
      document.removeEventListener('focusin', handleFocusIn, true);
      document.removeEventListener('focusout', handleFocusOut, true);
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

    if (metrics.standaloneFullHeight !== null) {
      // iOS Standalone PWA short-ICB compensation: fill the entire physical screen height down
      // to the physical bottom edge behind the Home Indicator so no ~54-59pt black strip appears.
      const standaloneStyle: CSSProperties & Record<string, string | number> = {
        position: 'fixed',
        top: 0,
        right: 0,
        bottom: 'auto',
        left: 0,
        height: `${metrics.standaloneFullHeight}px`,
        '--friday-mobile-safe-bottom': SAFE_BOTTOM_RESTING,
        '--friday-mobile-keyboard-open': '0',
      };
      return standaloneStyle;
    }

    // At rest (keyboard closed), anchor all four edges with `height: auto` so mobile Safari /
    // modern PWA extends cleanly behind the home indicator without locking to a shorter visualViewport height.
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
  }, [metrics.height, metrics.keyboardOpen, metrics.standaloneFullHeight, metrics.top]);

  return {
    containerStyle,
    keyboardOpen: metrics.keyboardOpen,
    isStandalonePwa: metrics.isStandalonePwa,
    viewportHeight: metrics.height,
    viewportOffsetTop: metrics.top,
  };
}

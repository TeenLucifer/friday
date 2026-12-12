import { useCallback, useEffect, useRef, useState } from 'react';

import { GROUP_MAIN_CHANNEL_ID } from '@/modules/group-chat';
import type { MobileRouteView } from '@/shared/types';

type MobileHistoryState = {
  __fridayMobileStack: true;
  depth: number;
  view: MobileRouteView;
};

type MobileOverlaySentinelState = {
  __fridayMobileOverlaySentinel: true;
  overlayKey: string;
};

type OverlayDismisserEntry = {
  dismiss: () => boolean;
  hasHistorySentinel: boolean;
};

function isMobileHistoryState(value: unknown): value is MobileHistoryState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<MobileHistoryState>;
  return (
    candidate.__fridayMobileStack === true
    && typeof candidate.depth === 'number'
    && candidate.depth >= 0
    && Boolean(candidate.view && typeof candidate.view === 'object' && typeof candidate.view.kind === 'string')
  );
}

/** Reads `?channelId=...` or `?openGroup=1` deep links so mobile starts on `chat` while keeping `list` at stack depth 0. */
export function resolveInitialMobileStack(search?: string): MobileRouteView[] {
  const rawSearch = search !== undefined
    ? search
    : typeof window !== 'undefined'
      ? window.location.search
      : '';
  const params = new URLSearchParams(rawSearch);
  const channelId = params.get('channelId')?.trim();
  if (channelId) {
    return [{ kind: 'list' }, { kind: 'chat', channelId }];
  }
  if (params.get('openGroup') === '1') {
    return [{ kind: 'list' }, { kind: 'chat', channelId: GROUP_MAIN_CHANNEL_ID }];
  }
  return [{ kind: 'list' }];
}

export type PushMobileRouteOptions = {
  /** Reuses an existing temporary overlay sentinel history slot via `replaceState` instead of pushing a second entry. */
  replaceCurrentHistory?: boolean;
};

export type RegisterOverlayDismissOptions = {
  /** True when the overlay pushed its own temporary history sentinel (e.g. depth-0 bottom sheet). */
  hasHistorySentinel?: boolean;
};

export type UseMobileNavStackResult = {
  stack: readonly MobileRouteView[];
  currentView: MobileRouteView;
  canGoBack: boolean;
  push: (view: MobileRouteView, options?: PushMobileRouteOptions) => void;
  replace: (view: MobileRouteView) => void;
  popToRoot: () => void;
  goBack: () => void;
  /**
   * Registers an active overlay (e.g. vaul bottom sheet or image lightbox) so browser/hardware Back
   * closes the overlay first before popping the view stack. Returns an unregister callback.
   */
  registerOverlayDismiss: (
    dismiss: () => boolean,
    options?: RegisterOverlayDismissOptions,
  ) => () => void;
  /** Pushes a temporary browser history sentinel for overlays opened at depth 0 so hardware Back closes them in-app. */
  pushOverlaySentinel: (overlayKey: string) => void;
  /** Consumes an active depth-0 overlay sentinel either by stepping history back (`back`) or reserving its slot (`reuse`). */
  consumeOverlaySentinel: (mode: 'back' | 'reuse') => boolean;
  /** Persisted scroll position for `MobileChannelListView` so returning from `chat` never jumps to top. */
  listScrollTopRef: React.MutableRefObject<number>;
};

/**
 * Single-column drill-down route stack with bidirectional `history.pushState` / `popstate` sync,
 * overlay-first dismissal on Back, depth-0 overlay history sentinels, deep-link initialization,
 * and list scroll retention. Leaves screen left edge `0-24px` untouched for native swipe-back gestures.
 */
export function useMobileNavStack(initialSearch?: string): UseMobileNavStackResult {
  // Navigation stack of mobile drill-down views (depth 0 is always the persistent channel list).
  const [stack, setStack] = useState<MobileRouteView[]>(() => resolveInitialMobileStack(initialSearch));
  const stackRef = useRef<MobileRouteView[]>(stack);
  const listScrollTopRef = useRef(0);
  const overlayDismissersRef = useRef<OverlayDismisserEntry[]>([]);
  const initializedHistoryRef = useRef(false);
  const overlaySentinelActiveRef = useRef(false);
  const ignoreNextPopStateRef = useRef(false);

  // Sync ref after commit (never mutate ref during render so StrictMode & React Compiler stay clean).
  useEffect(() => {
    stackRef.current = stack;
  }, [stack]);

  // Anchor history entries once on mount so iOS edge-swipe / Android Back always lands cleanly on `list`.
  useEffect(() => {
    if (initializedHistoryRef.current || typeof window === 'undefined') return;
    initializedHistoryRef.current = true;
    const initial = stackRef.current;
    try {
      window.history.replaceState(
        { __fridayMobileStack: true, depth: 0, view: { kind: 'list' } } satisfies MobileHistoryState,
        '',
      );
      for (let i = 1; i < initial.length; i += 1) {
        window.history.pushState(
          { __fridayMobileStack: true, depth: i, view: initial[i]! } satisfies MobileHistoryState,
          '',
        );
      }
    } catch {
      // Ignore restricted history API environments.
    }
  }, []);

  const dismissTopOverlay = useCallback((): { dismissed: boolean; consumedSentinel: boolean } => {
    const list = overlayDismissersRef.current;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i];
      if (entry && entry.dismiss()) {
        const consumedSentinel = entry.hasHistorySentinel && overlaySentinelActiveRef.current;
        if (consumedSentinel) {
          overlaySentinelActiveRef.current = false;
        }
        return { dismissed: true, consumedSentinel };
      }
    }
    return { dismissed: false, consumedSentinel: false };
  }, []);

  const registerOverlayDismiss = useCallback(
    (dismiss: () => boolean, options?: RegisterOverlayDismissOptions) => {
      const entry: OverlayDismisserEntry = {
        dismiss,
        hasHistorySentinel: Boolean(options?.hasHistorySentinel),
      };
      overlayDismissersRef.current.push(entry);
      return () => {
        const idx = overlayDismissersRef.current.indexOf(entry);
        if (idx >= 0) {
          overlayDismissersRef.current.splice(idx, 1);
        }
      };
    },
    [],
  );

  const pushOverlaySentinel = useCallback((overlayKey: string) => {
    if (overlaySentinelActiveRef.current || typeof window === 'undefined') return;
    overlaySentinelActiveRef.current = true;
    try {
      window.history.pushState(
        { __fridayMobileOverlaySentinel: true, overlayKey } satisfies MobileOverlaySentinelState,
        '',
      );
    } catch {
      overlaySentinelActiveRef.current = false;
    }
  }, []);

  const consumeOverlaySentinel = useCallback((mode: 'back' | 'reuse'): boolean => {
    if (!overlaySentinelActiveRef.current) return false;
    overlaySentinelActiveRef.current = false;
    if (mode === 'back' && typeof window !== 'undefined' && typeof window.history.back === 'function') {
      ignoreNextPopStateRef.current = true;
      window.history.back();
    }
    return true;
  }, []);

  // Compute next stack and perform history side effects OUTSIDE `setStack` so React.StrictMode never double-pushes.
  const push = useCallback((view: MobileRouteView, options?: PushMobileRouteOptions) => {
    const next = [...stackRef.current, view];
    stackRef.current = next;
    setStack(next);
    if (typeof window !== 'undefined') {
      const historyPayload: MobileHistoryState = {
        __fridayMobileStack: true,
        depth: next.length - 1,
        view,
      };
      try {
        if (options?.replaceCurrentHistory) {
          window.history.replaceState(historyPayload, '');
        } else {
          window.history.pushState(historyPayload, '');
        }
      } catch {
        // Ignore history errors in constrained contexts.
      }
    }
  }, []);

  const replace = useCallback((view: MobileRouteView) => {
    const prev = stackRef.current;
    const next = prev.length > 1 ? [...prev.slice(0, -1), view] : [view];
    stackRef.current = next;
    setStack(next);
    if (typeof window !== 'undefined') {
      try {
        window.history.replaceState(
          { __fridayMobileStack: true, depth: next.length - 1, view } satisfies MobileHistoryState,
          '',
        );
      } catch {
        // Ignore history replace errors.
      }
    }
  }, []);

  const popToRoot = useCallback(() => {
    if (stackRef.current.length <= 1) return;
    const rootStack: MobileRouteView[] = [{ kind: 'list' }];
    stackRef.current = rootStack;
    setStack(rootStack);
    if (typeof window !== 'undefined') {
      try {
        window.history.replaceState(
          { __fridayMobileStack: true, depth: 0, view: { kind: 'list' } } satisfies MobileHistoryState,
          '',
        );
      } catch {
        // Ignore history errors.
      }
    }
  }, []);

  const goBack = useCallback(() => {
    const overlayResult = dismissTopOverlay();
    if (overlayResult.dismissed) {
      if (overlayResult.consumedSentinel && typeof window !== 'undefined' && typeof window.history.back === 'function') {
        ignoreNextPopStateRef.current = true;
        window.history.back();
      }
      return;
    }
    if (stackRef.current.length <= 1) {
      const rootStack: MobileRouteView[] = [{ kind: 'list' }];
      stackRef.current = rootStack;
      setStack(rootStack);
      return;
    }
    if (typeof window !== 'undefined' && typeof window.history.back === 'function') {
      window.history.back();
      return;
    }
    const popped = stackRef.current.slice(0, -1);
    stackRef.current = popped;
    setStack(popped);
  }, [dismissTopOverlay]);

  // Synchronize browser Back / iOS swipe-back / Android hardware back via `popstate`.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const handlePopState = (event: PopStateEvent) => {
      if (ignoreNextPopStateRef.current) {
        ignoreNextPopStateRef.current = false;
        return;
      }

      // If a bottom sheet, lightbox, or floating menu is open, close it first before popping the route.
      const overlayResult = dismissTopOverlay();
      if (overlayResult.dismissed) {
        // Sentinel-backed depth-0 overlays already consumed their temporary history entry on popstate.
        if (!overlayResult.consumedSentinel) {
          const current = stackRef.current;
          const topView = current[current.length - 1] ?? { kind: 'list' as const };
          try {
            window.history.pushState(
              { __fridayMobileStack: true, depth: current.length - 1, view: topView } satisfies MobileHistoryState,
              '',
            );
          } catch {
            // Ignore history errors.
          }
        }
        return;
      }

      const state = event.state;
      if (isMobileHistoryState(state)) {
        const prev = stackRef.current;
        const targetLen = Math.max(1, state.depth + 1);
        let next: MobileRouteView[];
        if (targetLen <= prev.length) {
          next = prev.slice(0, targetLen);
          next[next.length - 1] = state.view;
        } else {
          next = [...prev, state.view];
        }
        stackRef.current = next;
        setStack(next);
        return;
      }

      // Fallback when returning onto an untagged history entry: pop one frame safely to `list`.
      const prev = stackRef.current;
      if (prev.length > 1) {
        const next = prev.slice(0, -1);
        stackRef.current = next;
        setStack(next);
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [dismissTopOverlay]);

  const currentView = stack[stack.length - 1] ?? { kind: 'list' as const };

  return {
    stack,
    currentView,
    canGoBack: stack.length > 1,
    push,
    replace,
    popToRoot,
    goBack,
    registerOverlayDismiss,
    pushOverlaySentinel,
    consumeOverlaySentinel,
    listScrollTopRef,
  };
}

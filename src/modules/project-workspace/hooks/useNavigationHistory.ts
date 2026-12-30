import { useCallback, useEffect, useRef, useState } from 'react';

import {
  buildNavigationHistoryEntryKey,
  canGoBackNavigation,
  canGoForwardNavigation,
  createNavigationHistoryState,
  getCurrentNavigationEntry,
  goBackNavigation,
  goForwardNavigation,
  MAX_NAVIGATION_HISTORY_ENTRIES,
  peekBackNavigationEntry,
  peekForwardNavigationEntry,
  pushNavigationHistory,
  type NavigationHistoryEntry,
  type NavigationHistoryEntryInput,
  type NavigationHistoryState,
  type NavigationPanelKind,
} from '@/modules/project-workspace/navigationHistory';
import {
  getOverlayStackSnapshot,
  isImeComposing,
  isImeComposingEvent,
} from '@/shared/ui';

const REPLAY_SETTLE_WINDOW_MS = 350;

export type UseNavigationHistoryOptions = {
  onNavigate: (entry: NavigationHistoryEntry, direction: 'back' | 'forward') => void;
  maxEntries?: number;
  enableShortcuts?: boolean;
};

export type UseNavigationHistoryResult = {
  canGoBack: boolean;
  canGoForward: boolean;
  currentEntry: NavigationHistoryEntry | null;
  backEntry: NavigationHistoryEntry | null;
  forwardEntry: NavigationHistoryEntry | null;
  historyCount: number;
  recordEntry: (input: NavigationHistoryEntryInput) => void;
  goBack: () => NavigationHistoryEntry | null;
  goForward: () => NavigationHistoryEntry | null;
};

/**
 * Returns `true` when focus or event target resides inside an input, textarea, select,
 * contenteditable editor (e.g. Tiptap/ProseMirror), or xterm terminal so workspace
 * navigation shortcuts never hijack typing or terminal keybindings.
 */
export function isEditableOrTerminalFocusTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (target.isContentEditable) {
    return true;
  }
  return Boolean(
    target.closest(
      '[contenteditable="true"], [contenteditable=""], [role="textbox"], .ProseMirror, .xterm',
    ),
  );
}

/**
 * Guards workspace back/forward keyboard shortcuts against IME composition,
 * text inputs/terminals, already-handled events, and active overlay layers.
 */
export function shouldIgnoreNavigationShortcutEvent(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return true;
  if (isImeComposingEvent(event) || isImeComposing()) return true;
  if (isEditableOrTerminalFocusTarget(event.target)) return true;
  if (typeof document !== 'undefined' && isEditableOrTerminalFocusTarget(document.activeElement)) {
    return true;
  }
  if (getOverlayStackSnapshot().length > 0) return true;
  return false;
}

export function matchNavigationShortcutDirection(
  event: KeyboardEvent,
): 'back' | 'forward' | null {
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    if (event.key === 'ArrowLeft') return 'back';
    if (event.key === 'ArrowRight') return 'forward';
  }
  if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    if (event.key === '[') return 'back';
    if (event.key === ']') return 'forward';
  }
  return null;
}

/**
 * React hook managing the workspace cross-panel navigation history stack (`← / →`),
 * replay suppression guards (preventing back/forward jumps from polluting history),
 * and IME/input-safe global keyboard shortcuts (`Alt+←/→` and `⌘[/]`).
 */
export function useNavigationHistory({
  onNavigate,
  maxEntries = MAX_NAVIGATION_HISTORY_ENTRIES,
  enableShortcuts = true,
}: UseNavigationHistoryOptions): UseNavigationHistoryResult {
  const [historyState, setHistoryState] = useState<NavigationHistoryState>(() =>
    createNavigationHistoryState(),
  );

  const stateRef = useRef<NavigationHistoryState>(historyState);
  const onNavigateRef = useRef(onNavigate);
  const maxEntriesRef = useRef(maxEntries);
  const syncReplayingRef = useRef(false);
  const syncReplayTargetKeyRef = useRef<string | null>(null);
  const syncReplayMatchedRef = useRef(false);
  const pendingReplayRef = useRef<{
    targetKey: string;
    targetKind: NavigationPanelKind;
    staleKey: string | null;
    expiresAt: number;
  } | null>(null);

  useEffect(() => {
    onNavigateRef.current = onNavigate;
  }, [onNavigate]);

  useEffect(() => {
    maxEntriesRef.current = maxEntries;
  }, [maxEntries]);

  const recordEntry = useCallback((input: NavigationHistoryEntryInput) => {
    const candidateKey = buildNavigationHistoryEntryKey(input);
    if (syncReplayingRef.current) {
      if (syncReplayTargetKeyRef.current && candidateKey === syncReplayTargetKeyRef.current) {
        syncReplayMatchedRef.current = true;
      }
      return;
    }

    const pending = pendingReplayRef.current;
    if (pending) {
      if (Date.now() > pending.expiresAt) {
        pendingReplayRef.current = null;
      } else if (candidateKey === pending.targetKey) {
        pendingReplayRef.current = null;
      } else if (
        input.kind === pending.targetKind
        && (
          (pending.staleKey !== null && candidateKey === pending.staleKey)
          || (pending.targetKind === 'files' && !input.filePath)
        )
      ) {
        // Ignore only the pre-replay stale state (or transient empty files shell) while context settles;
        // genuine user navigation to a brand-new channel/file records immediately without waiting.
        return;
      } else {
        pendingReplayRef.current = null;
      }
    }

    const nextState = pushNavigationHistory(stateRef.current, input, maxEntriesRef.current);
    if (nextState !== stateRef.current) {
      stateRef.current = nextState;
      setHistoryState(nextState);
    }
  }, []);

  const navigateStep = useCallback((direction: 'back' | 'forward'): NavigationHistoryEntry | null => {
    const previousEntry = getCurrentNavigationEntry(stateRef.current);
    const result =
      direction === 'back'
        ? goBackNavigation(stateRef.current)
        : goForwardNavigation(stateRef.current);
    if (!result.entry) return null;

    stateRef.current = result.state;
    setHistoryState(result.state);
    pendingReplayRef.current = {
      targetKey: result.entry.key,
      targetKind: result.entry.kind,
      staleKey: previousEntry?.key ?? null,
      expiresAt: Date.now() + REPLAY_SETTLE_WINDOW_MS,
    };

    syncReplayingRef.current = true;
    syncReplayTargetKeyRef.current = result.entry.key;
    syncReplayMatchedRef.current = false;
    try {
      onNavigateRef.current(result.entry, direction);
    } finally {
      syncReplayingRef.current = false;
      syncReplayTargetKeyRef.current = null;
      if (syncReplayMatchedRef.current) {
        pendingReplayRef.current = null;
      }
      syncReplayMatchedRef.current = false;
    }

    return result.entry;
  }, []);

  const goBack = useCallback(() => navigateStep('back'), [navigateStep]);
  const goForward = useCallback(() => navigateStep('forward'), [navigateStep]);

  useEffect(() => {
    if (!enableShortcuts || typeof window === 'undefined') return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      const direction = matchNavigationShortcutDirection(event);
      if (!direction) return;
      if (shouldIgnoreNavigationShortcutEvent(event)) return;
      if (direction === 'back') {
        if (!canGoBackNavigation(stateRef.current)) return;
        event.preventDefault();
        goBack();
      } else {
        if (!canGoForwardNavigation(stateRef.current)) return;
        event.preventDefault();
        goForward();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [enableShortcuts, goBack, goForward]);

  return {
    canGoBack: canGoBackNavigation(historyState),
    canGoForward: canGoForwardNavigation(historyState),
    currentEntry: getCurrentNavigationEntry(historyState),
    backEntry: peekBackNavigationEntry(historyState),
    forwardEntry: peekForwardNavigationEntry(historyState),
    historyCount: historyState.entries.length,
    recordEntry,
    goBack,
    goForward,
  };
}

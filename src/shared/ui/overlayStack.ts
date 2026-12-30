import { useEffect, useId, useRef } from 'react';

import {
  canBackgroundStealFocus,
  installGlobalImeGuard,
  isImeComposingEvent,
} from '@/shared/ui/imeGuard';

export type OverlayLayerKind = 'dialog' | 'context-menu' | 'select' | 'popover' | 'lightbox';

export type OverlayCloseReason = 'escape' | 'superseded';

export type OverlayLayerRegistration = {
  id: string;
  kind: OverlayLayerKind;
  close: (reason?: OverlayCloseReason) => void;
  closeOnEscape?: boolean;
  lockBodyScroll?: boolean;
  canClose?: () => boolean;
};

type InternalOverlayLayer = {
  id: string;
  kind: OverlayLayerKind;
  close: (reason?: OverlayCloseReason) => void;
  closeOnEscape: boolean;
  lockBodyScroll: boolean;
  canClose?: () => boolean;
};

type ContextMenuOpenListener = (incomingOwnerId: string) => void;

const overlayStack: InternalOverlayLayer[] = [];
const activeScrollLocks = new Set<string>();
const contextMenuOpenListeners = new Set<ContextMenuOpenListener>();

let savedBodyOverflow: string | null = null;
let escapeListenerAttached = false;
let nextAutoId = 1;

function nextLockId(prefix: string): string {
  const id = `${prefix}-${nextAutoId}`;
  nextAutoId += 1;
  return id;
}

const UNMANAGED_LEGACY_POPOVER_SELECTOR = [
  '[data-escape-layer="friday-select"]:not([data-overlay-managed="true"])',
  '[data-escape-layer][role="menu"]:not([data-overlay-managed="true"])',
  '[data-escape-layer][role="listbox"]:not([data-overlay-managed="true"])',
].join(', ');

function hasUnmanagedLegacyEscapeLayer(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector(UNMANAGED_LEGACY_POPOVER_SELECTOR));
}

function handleGlobalEscapeCapture(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.defaultPrevented) {
    return;
  }
  if (isImeComposingEvent(event)) {
    return;
  }
  if (overlayStack.length === 0) {
    return;
  }

  let topEntry: InternalOverlayLayer | null = null;
  for (let i = overlayStack.length - 1; i >= 0; i -= 1) {
    const candidate = overlayStack[i];
    if (candidate && candidate.closeOnEscape) {
      topEntry = candidate;
      break;
    }
  }
  if (!topEntry) {
    return;
  }

  // Coexist safely with legacy unmanaged popovers outside this stack (e.g. inline popovers
  // that declare `data-escape-layer` without `data-overlay-managed="true"`): yield so the
  // popover closes before an enclosing dialog underneath it.
  if (topEntry.kind === 'dialog' && hasUnmanagedLegacyEscapeLayer()) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();

  if (topEntry.canClose && !topEntry.canClose()) {
    return;
  }

  topEntry.close('escape');
}

function getEscapeEventTarget(): EventTarget | null {
  if (typeof window !== 'undefined') return window;
  if (typeof document !== 'undefined') return document;
  return null;
}

function syncGlobalEscapeListener(): void {
  const target = getEscapeEventTarget();
  if (!target) return;
  if (overlayStack.length > 0 && !escapeListenerAttached) {
    installGlobalImeGuard();
    target.addEventListener('keydown', handleGlobalEscapeCapture as EventListener, true);
    escapeListenerAttached = true;
  } else if (overlayStack.length === 0 && escapeListenerAttached) {
    target.removeEventListener('keydown', handleGlobalEscapeCapture as EventListener, true);
    escapeListenerAttached = false;
  }
}

/**
 * Reference-counted `document.body` scroll lock.
 * Safe for nested dialogs and out-of-order unmounts; double-releasing the same token is a no-op.
 */
export function acquireScrollLock(lockId: string = nextLockId('scroll-lock')): () => void {
  if (typeof document === 'undefined') {
    return () => {};
  }
  if (!activeScrollLocks.has(lockId)) {
    if (activeScrollLocks.size === 0) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    activeScrollLocks.add(lockId);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseScrollLock(lockId);
  };
}

/** Releases one previously acquired scroll lock token. */
export function releaseScrollLock(lockId: string): void {
  if (!activeScrollLocks.delete(lockId)) return;
  if (activeScrollLocks.size === 0 && typeof document !== 'undefined') {
    document.body.style.overflow = savedBodyOverflow ?? '';
    savedBodyOverflow = null;
  }
}

/** Returns the current number of active scroll locks. */
export function getActiveScrollLockCount(): number {
  return activeScrollLocks.size;
}

/**
 * Closes every registered `'context-menu'` overlay in the stack except `exceptLayerId`.
 */
export function closeOtherContextMenus(exceptLayerId?: string): void {
  const existingMenus = overlayStack.filter(
    (entry) => entry.kind === 'context-menu' && entry.id !== exceptLayerId,
  );
  for (const menu of existingMenus) {
    try {
      menu.close('superseded');
    } catch {
      // Ignore individual menu teardown errors so remaining menus still close.
    }
  }
}

/**
 * Broadcasts that a context-menu owner (`ownerId`) is opening so sibling `useContextMenu`
 * instances close immediately (mutually exclusive context menus across the app).
 */
export function broadcastContextMenuOpen(ownerId: string = nextLockId('ctx-owner')): void {
  for (const listener of Array.from(contextMenuOpenListeners)) {
    try {
      listener(ownerId);
    } catch {
      // Ignore subscriber errors.
    }
  }
}

/** Subscribes to context-menu mutual-exclusion broadcasts. */
export function subscribeContextMenuOpen(listener: ContextMenuOpenListener): () => void {
  contextMenuOpenListeners.add(listener);
  return () => {
    contextMenuOpenListeners.delete(listener);
  };
}

/**
 * Registers an overlay layer onto the global LIFO stack.
 * Returns an idempotent unregister function that removes the layer and releases its scroll lock.
 */
export function registerOverlayLayer(entry: OverlayLayerRegistration): () => void {
  const internal: InternalOverlayLayer = {
    id: entry.id,
    kind: entry.kind,
    close: entry.close,
    closeOnEscape: entry.closeOnEscape ?? true,
    lockBodyScroll: entry.lockBodyScroll ?? false,
    canClose: entry.canClose,
  };

  if (internal.kind === 'context-menu') {
    closeOtherContextMenus(internal.id);
  }

  const existingIdx = overlayStack.findIndex((item) => item.id === internal.id);
  if (existingIdx >= 0) {
    overlayStack.splice(existingIdx, 1);
  }
  overlayStack.push(internal);

  const releaseLock = internal.lockBodyScroll ? acquireScrollLock(`overlay:${internal.id}`) : null;
  syncGlobalEscapeListener();

  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    const idx = overlayStack.findIndex((item) => item.id === internal.id);
    if (idx >= 0) {
      overlayStack.splice(idx, 1);
    }
    releaseLock?.();
    syncGlobalEscapeListener();
  };
}

/** Returns true when `id` is currently the topmost layer in the overlay stack. */
export function isOverlayTop(id: string): boolean {
  const top = overlayStack[overlayStack.length - 1];
  return Boolean(top && top.id === id);
}

/** Returns true when `id` is currently the topmost layer of a given `kind`. */
export function isTopOverlayOfKind(id: string, kind: OverlayLayerKind): boolean {
  for (let i = overlayStack.length - 1; i >= 0; i -= 1) {
    if (overlayStack[i]?.kind === kind) {
      return overlayStack[i]?.id === id;
    }
  }
  return false;
}

/** Returns a read-only snapshot of active overlay layers (bottom -> top). */
export function getOverlayStackSnapshot(): readonly { id: string; kind: OverlayLayerKind }[] {
  return overlayStack.map((entry) => ({ id: entry.id, kind: entry.kind }));
}

function isFocusableCandidate(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
  if (typeof el.focus !== 'function') return false;
  return true;
}

/**
 * Safely returns focus after closing a dialog, select, or menu:
 * - verifies `isConnected` (skips detached/unmounted elements);
 * - refuses to steal focus from an active IME composition on another element;
 * - passes `{ preventScroll: true }` so viewport scroll position never jumps.
 */
export function restoreFocusSafely(
  primary: HTMLElement | null | undefined,
  fallback?: HTMLElement | null | undefined,
): boolean {
  const target = isFocusableCandidate(primary)
    ? primary
    : isFocusableCandidate(fallback)
      ? fallback
      : null;

  if (!target) {
    return false;
  }
  if (!canBackgroundStealFocus(target)) {
    return false;
  }
  try {
    target.focus({ preventScroll: true });
  } catch {
    target.focus();
  }
  return true;
}

export type UseOverlayLayerOptions = {
  open: boolean;
  kind: OverlayLayerKind;
  onClose: (reason?: OverlayCloseReason) => void;
  closeOnEscape?: boolean;
  lockBodyScroll?: boolean;
  canClose?: () => boolean;
  layerId?: string;
};

/**
 * React hook that registers an open overlay onto the global LIFO stack in exact open order
 * (callback refs are kept fresh without re-ordering the stack on parent re-renders).
 */
export function useOverlayLayer({
  open,
  kind,
  onClose,
  closeOnEscape = true,
  lockBodyScroll = false,
  canClose,
  layerId,
}: UseOverlayLayerOptions): string {
  const generatedId = useId();
  const resolvedId = layerId ?? generatedId;

  const onCloseRef = useRef(onClose);
  const canCloseRef = useRef(canClose);
  useEffect(() => {
    onCloseRef.current = onClose;
    canCloseRef.current = canClose;
  });

  useEffect(() => {
    if (!open) return undefined;
    return registerOverlayLayer({
      id: resolvedId,
      kind,
      closeOnEscape,
      lockBodyScroll,
      close: (reason) => onCloseRef.current(reason),
      canClose: () => (canCloseRef.current ? canCloseRef.current() : true),
    });
  }, [closeOnEscape, kind, lockBodyScroll, open, resolvedId]);

  return resolvedId;
}

/** Clears the overlay stack, scroll locks, and listeners (for isolated unit tests). */
export function __resetOverlayStackForTests(): void {
  overlayStack.length = 0;
  activeScrollLocks.clear();
  contextMenuOpenListeners.clear();
  if (typeof document !== 'undefined') {
    if (savedBodyOverflow !== null) {
      document.body.style.overflow = savedBodyOverflow;
    } else {
      document.body.style.overflow = '';
    }
  }
  const target = getEscapeEventTarget();
  if (target && escapeListenerAttached) {
    target.removeEventListener('keydown', handleGlobalEscapeCapture as EventListener, true);
    escapeListenerAttached = false;
  }
  savedBodyOverflow = null;
}

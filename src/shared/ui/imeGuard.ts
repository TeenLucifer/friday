/**
 * Global capture-phase Chinese/CJK IME composition guard.
 *
 * Prevents background focus-theft (e.g., dialog auto-focus, terminal refocus, toast/notification
 * focus returns) and premature `Enter` / `Escape` shortcut execution while a user is composing
 * text with an IME, including macOS Safari/WebKit's post-`compositionend` `Enter` quirk.
 */

export const DEFAULT_SAFARI_COMPOSITION_END_GRACE_MS = 50;

export type ImeGuardState = {
  composing: boolean;
  activeElement: HTMLElement | null;
};

type ImeStateListener = (state: ImeGuardState) => void;

type NativeOrReactKeyboardEvent = {
  key?: string;
  keyCode?: number;
  which?: number;
  isComposing?: boolean;
  target?: EventTarget | null;
  nativeEvent?: {
    key?: string;
    keyCode?: number;
    which?: number;
    isComposing?: boolean;
    target?: EventTarget | null;
  };
};

let installed = false;
let composing = false;
let activeImeElement: HTMLElement | null = null;
let lastEndedElement: HTMLElement | null = null;
let lastCompositionEndAt = 0;

const listeners = new Set<ImeStateListener>();

function emitState(): void {
  const snapshot: ImeGuardState = {
    composing,
    activeElement: activeImeElement,
  };
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch {
      // Listener errors must never disrupt capture-phase IME tracking.
    }
  }
}

function asHtmlElement(target: EventTarget | null | undefined): HTMLElement | null {
  if (typeof HTMLElement === 'undefined') return null;
  return target instanceof HTMLElement ? target : null;
}

function syncDisconnectedActiveElement(): void {
  if (composing && activeImeElement && !activeImeElement.isConnected) {
    composing = false;
    activeImeElement = null;
    emitState();
  }
}

function handleCompositionStart(event: Event): void {
  const el = asHtmlElement(event.target);
  const changed = !composing || activeImeElement !== el;
  composing = true;
  activeImeElement = el;
  if (changed) {
    emitState();
  }
}

function handleCompositionUpdate(event: Event): void {
  const el = asHtmlElement(event.target);
  if (!composing || (el && activeImeElement !== el)) {
    composing = true;
    activeImeElement = el ?? activeImeElement;
    emitState();
  }
}

function handleCompositionEnd(event: Event): void {
  const el = asHtmlElement(event.target) ?? activeImeElement;
  lastEndedElement = el;
  lastCompositionEndAt = Date.now();
  if (composing || activeImeElement !== null) {
    composing = false;
    activeImeElement = null;
    emitState();
  }
}

function handleBlurCapture(event: Event): void {
  if (!composing) return;
  const target = asHtmlElement(event.target);
  if (!target || !activeImeElement || target === activeImeElement) {
    lastEndedElement = null;
    lastCompositionEndAt = 0;
    composing = false;
    activeImeElement = null;
    emitState();
  }
}

/**
 * Installs capture-phase IME composition listeners on `document` (idempotent, SSR-safe).
 */
export function installGlobalImeGuard(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener('compositionstart', handleCompositionStart, true);
  document.addEventListener('compositionupdate', handleCompositionUpdate, true);
  document.addEventListener('compositionend', handleCompositionEnd, true);
  document.addEventListener('blur', handleBlurCapture, true);
}

// Install proactively in browser environments so the very first compositionstart is never missed.
installGlobalImeGuard();

/** Returns true while any connected element on the page is mid-IME composition. */
export function isImeComposing(): boolean {
  installGlobalImeGuard();
  syncDisconnectedActiveElement();
  return composing;
}

/** Returns the currently composing element (or `null` when idle). */
export function getActiveImeElement(): HTMLElement | null {
  installGlobalImeGuard();
  syncDisconnectedActiveElement();
  return composing ? activeImeElement : null;
}

/**
 * Returns true if a keyboard event belongs to an active IME composition or falls inside the
 * post-`compositionend` `Enter` grace window (macOS Safari/WebKit).
 */
export function isImeComposingEvent(
  event: NativeOrReactKeyboardEvent | null | undefined,
  options?: { graceMs?: number; now?: number },
): boolean {
  installGlobalImeGuard();
  syncDisconnectedActiveElement();
  if (!event) return composing;

  const native = event.nativeEvent ?? event;
  const key = native.key ?? event.key;
  const keyCode = native.keyCode ?? event.keyCode;
  const which = native.which ?? event.which;

  if (native.isComposing === true || event.isComposing === true) {
    return true;
  }
  if (keyCode === 229 || which === 229 || key === 'Process' || key === 'Dead') {
    return true;
  }
  if (composing) {
    return true;
  }

  // Safari/WebKit commits IME via `compositionend` immediately before dispatching `keydown(Enter)`.
  if (key === 'Enter' && lastCompositionEndAt > 0) {
    const graceMs = options?.graceMs ?? DEFAULT_SAFARI_COMPOSITION_END_GRACE_MS;
    const now = options?.now ?? Date.now();
    if (graceMs > 0 && now - lastCompositionEndAt <= graceMs) {
      const target = asHtmlElement(native.target ?? event.target);
      if (!target || !lastEndedElement || target === lastEndedElement) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Returns false when an IME composition is active on another element so background panels,
 * terminals, or async focus-return effects do not steal focus mid-composition.
 */
export function canBackgroundStealFocus(target?: HTMLElement | null): boolean {
  installGlobalImeGuard();
  syncDisconnectedActiveElement();
  if (!composing) return true;
  if (target && activeImeElement && target === activeImeElement) {
    return true;
  }
  return false;
}

/**
 * Safely focuses an element only if it is connected to the DOM and will not interrupt an active
 * IME composition on another element. Uses `{ preventScroll: true }` by default.
 */
export function focusIfNotComposing(
  element: HTMLElement | null | undefined,
  options: FocusOptions = { preventScroll: true },
): boolean {
  if (!element || !element.isConnected) {
    return false;
  }
  if (!canBackgroundStealFocus(element)) {
    return false;
  }
  try {
    element.focus(options);
  } catch {
    element.focus();
  }
  return true;
}

/** Subscribes to global IME composition transitions. Returns an unsubscribe function. */
export function onImeStateChange(listener: ImeStateListener): () => void {
  installGlobalImeGuard();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Resets global IME guard state and listeners (for isolated unit tests). */
export function __resetImeGuardForTests(): void {
  if (installed && typeof document !== 'undefined') {
    document.removeEventListener('compositionstart', handleCompositionStart, true);
    document.removeEventListener('compositionupdate', handleCompositionUpdate, true);
    document.removeEventListener('compositionend', handleCompositionEnd, true);
    document.removeEventListener('blur', handleBlurCapture, true);
  }
  installed = false;
  composing = false;
  activeImeElement = null;
  lastEndedElement = null;
  lastCompositionEndAt = 0;
  listeners.clear();
}

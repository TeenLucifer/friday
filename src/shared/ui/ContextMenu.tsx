import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

import { isImeComposingEvent } from '@/shared/ui/imeGuard';
import {
  broadcastContextMenuOpen,
  restoreFocusSafely,
  subscribeContextMenuOpen,
  useOverlayLayer,
} from '@/shared/ui/overlayStack';
import { cn } from '@/shared/utils';

export type ContextMenuActionItem = {
  type?: 'item';
  id: string;
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void | Promise<void>;
};

export type ContextMenuSeparatorItem = {
  type: 'separator';
  id: string;
};

export type ContextMenuLabelItem = {
  type: 'label';
  id: string;
  label: string;
};

export type ContextMenuItem =
  | ContextMenuActionItem
  | ContextMenuSeparatorItem
  | ContextMenuLabelItem;

export type ContextMenuAnchor = {
  x: number;
  y: number;
};

export type ContextMenuState<T = void> = {
  anchor: ContextMenuAnchor;
  data: T;
};

export type AppContextMenuProps = {
  anchor: ContextMenuAnchor | null;
  items: readonly ContextMenuItem[];
  onClose: () => void;
  ariaLabel?: string;
  testId?: string;
};

const VIEWPORT_MARGIN = 8;
const FALLBACK_MENU_WIDTH = 204;
const FALLBACK_ITEM_HEIGHT = 30;
const FALLBACK_SEPARATOR_HEIGHT = 9;
const FALLBACK_LABEL_HEIGHT = 24;

function isActionItem(item: ContextMenuItem): item is ContextMenuActionItem {
  return item.type === undefined || item.type === 'item';
}

function sanitizeMenuItems(items: readonly ContextMenuItem[]): ContextMenuItem[] {
  const result: ContextMenuItem[] = [];
  for (const item of items) {
    if (item.type === 'separator') {
      if (result.length === 0) continue;
      if (result[result.length - 1]?.type === 'separator') continue;
    }
    result.push(item);
  }
  while (result.length > 0 && result[result.length - 1]?.type === 'separator') {
    result.pop();
  }
  return result;
}

function estimateMenuHeight(items: readonly ContextMenuItem[]): number {
  let height = 8;
  for (const item of items) {
    if (item.type === 'separator') height += FALLBACK_SEPARATOR_HEIGHT;
    else if (item.type === 'label') height += FALLBACK_LABEL_HEIGHT;
    else height += FALLBACK_ITEM_HEIGHT;
  }
  return height;
}

function computeClampedMenuPosition(
  anchor: ContextMenuAnchor,
  menuWidth: number,
  menuHeight: number,
): { left: number; top: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768;

  let left = anchor.x;
  if (left + menuWidth > vw - VIEWPORT_MARGIN) {
    left = anchor.x - menuWidth;
  }
  left = Math.max(VIEWPORT_MARGIN, Math.min(left, Math.max(VIEWPORT_MARGIN, vw - menuWidth - VIEWPORT_MARGIN)));

  let top = anchor.y;
  if (top + menuHeight > vh - VIEWPORT_MARGIN) {
    top = anchor.y - menuHeight;
  }
  top = Math.max(VIEWPORT_MARGIN, Math.min(top, Math.max(VIEWPORT_MARGIN, vh - menuHeight - VIEWPORT_MARGIN)));

  return { left, top };
}

/**
 * Shared context-menu state hook across project-workspace, group-chat, sidebar, and agents modules.
 * Preserves Shift+Right-Click as an escape hatch for the browser native context menu.
 */
export function useContextMenu<T = void>() {
  const ownerId = useId();
  const [state, setState] = useState<ContextMenuState<T> | null>(null);

  useEffect(() => {
    return subscribeContextMenuOpen((incomingOwnerId) => {
      if (incomingOwnerId !== ownerId) {
        setState(null);
      }
    });
  }, [ownerId]);

  const open = useCallback(
    (
      event: ReactMouseEvent | MouseEvent,
      ...args: T extends void ? [data?: T] : [data: T]
    ) => {
      // Shift+Right-Click bypasses the custom menu so native browser tools stay reachable.
      if (event.shiftKey) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      broadcastContextMenuOpen(ownerId);
      setState({
        anchor: { x: event.clientX, y: event.clientY },
        data: args[0] as T,
      });
    },
    [ownerId],
  );

  const close = useCallback(() => {
    setState(null);
  }, []);

  return { state, open, close };
}

/**
 * Global pixel-styled context menu rendered in a document.body portal with viewport clamping,
 * outside-click/Escape/resize/blur/scroll dismissal, and full keyboard navigation.
 */
export function AppContextMenu({
  anchor,
  items,
  onClose,
  ariaLabel = '上下文菜单',
  testId,
}: AppContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const sanitizedItems = useMemo(() => sanitizeMenuItems(items), [items]);
  const isOpen = Boolean(anchor && sanitizedItems.length > 0);

  useOverlayLayer({
    open: isOpen,
    kind: 'context-menu',
    closeOnEscape: true,
    onClose: (reason) => {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      onCloseRef.current();
      if (reason !== 'superseded') {
        restoreFocusSafely(prev);
      }
    },
  });
  const enabledIndices = useMemo(() => {
    const indices: number[] = [];
    for (let i = 0; i < sanitizedItems.length; i += 1) {
      const item = sanitizedItems[i];
      if (isActionItem(item) && !item.disabled) {
        indices.push(i);
      }
    }
    return indices;
  }, [sanitizedItems]);

  const [activeState, setActiveState] = useState<{ anchor: ContextMenuAnchor | null; index: number }>({
    anchor,
    index: -1,
  });
  const activeIndex = activeState.anchor === anchor ? activeState.index : -1;
  const setActiveIndex = useCallback(
    (index: number) => {
      setActiveState({ anchor, index });
    },
    [anchor],
  );
  const [measuredPos, setMeasuredPos] = useState<{
    anchor: ContextMenuAnchor;
    left: number;
    top: number;
  } | null>(null);
  const position =
    measuredPos && measuredPos.anchor === anchor
      ? { left: measuredPos.left, top: measuredPos.top }
      : anchor
        ? computeClampedMenuPosition(anchor, FALLBACK_MENU_WIDTH, estimateMenuHeight(sanitizedItems))
        : { left: 0, top: 0 };

  useLayoutEffect(() => {
    if (!anchor) {
      previousFocusRef.current = null;
      return;
    }
    const el = menuRef.current;
    if (
      typeof document !== 'undefined'
      && document.activeElement instanceof HTMLElement
      && (!el || !el.contains(document.activeElement))
    ) {
      previousFocusRef.current = document.activeElement;
    }
    const rect = el?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : FALLBACK_MENU_WIDTH;
    const height = rect && rect.height > 0 ? rect.height : estimateMenuHeight(sanitizedItems);
    const next = computeClampedMenuPosition(anchor, width, height);
    setMeasuredPos({ anchor, left: next.left, top: next.top });
    el?.focus?.({ preventScroll: true });
  }, [anchor, sanitizedItems]);

  const triggerItem = useCallback((item: ContextMenuActionItem) => {
    if (item.disabled) return;
    onCloseRef.current();
    void item.onSelect();
  }, []);

  useEffect(() => {
    if (!anchor) return;

    // Snapshot scroll positions of containers beneath the right-click anchor so asynchronous
    // browser `scroll` events queued just before opening (e.g. from scrollIntoView or trackpad
    // tail inertia with 0px movement after open) cannot immediately dismiss the newly opened menu.
    const initialScrollOffsets = new Map<Element, { top: number; left: number }>();
    if (typeof document !== 'undefined' && typeof document.elementsFromPoint === 'function') {
      try {
        const hitElements = document.elementsFromPoint(anchor.x, anchor.y);
        for (const el of hitElements) {
          let cursor: Element | null = el;
          while (cursor && !initialScrollOffsets.has(cursor)) {
            initialScrollOffsets.set(cursor, {
              top: cursor.scrollTop,
              left: cursor.scrollLeft,
            });
            cursor = cursor.parentElement;
          }
        }
      } catch {
        // Ignore environments where elementsFromPoint is unavailable or throws.
      }
    }

    const dismiss = () => onCloseRef.current();
    const dismissIfOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) {
        return;
      }
      dismiss();
    };
    const handleScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) {
        return;
      }
      if (target instanceof Element) {
        const initial = initialScrollOffsets.get(target);
        if (
          initial
          && Math.abs(target.scrollTop - initial.top) < 2
          && Math.abs(target.scrollLeft - initial.left) < 2
        ) {
          return;
        }
      }
      dismiss();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || isImeComposingEvent(event)) {
        return;
      }

      if (enabledIndices.length === 0) {
        return;
      }

      const focusItemAt = (nextIndex: number) => {
        setActiveIndex(nextIndex);
        itemRefs.current[nextIndex]?.focus({ preventScroll: true });
      };

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        const pos = enabledIndices.indexOf(activeIndex);
        const nextIdx = pos >= 0
          ? enabledIndices[(pos + 1) % enabledIndices.length]
          : enabledIndices[0];
        focusItemAt(nextIdx);
        return;
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        const pos = enabledIndices.indexOf(activeIndex);
        const nextIdx = pos >= 0
          ? enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length]
          : enabledIndices[enabledIndices.length - 1];
        focusItemAt(nextIdx);
        return;
      }

      if (event.key === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        focusItemAt(enabledIndices[0]);
        return;
      }

      if (event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        focusItemAt(enabledIndices[enabledIndices.length - 1]);
        return;
      }

      if (event.key === 'Enter') {
        const candidateIdx =
          activeIndex >= 0
            ? activeIndex
            : itemRefs.current.findIndex((btn) => btn && btn === document.activeElement);
        if (candidateIdx >= 0) {
          const item = sanitizedItems[candidateIdx];
          if (item && isActionItem(item) && !item.disabled) {
            event.preventDefault();
            event.stopPropagation();
            triggerItem(item);
          }
        }
      }
    };

    window.addEventListener('pointerdown', dismissIfOutside, true);
    window.addEventListener('mousedown', dismissIfOutside, true);
    window.addEventListener('contextmenu', dismissIfOutside, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    window.addEventListener('scroll', handleScroll, true);

    return () => {
      window.removeEventListener('pointerdown', dismissIfOutside, true);
      window.removeEventListener('mousedown', dismissIfOutside, true);
      window.removeEventListener('contextmenu', dismissIfOutside, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [activeIndex, anchor, enabledIndices, sanitizedItems, setActiveIndex, triggerItem]);

  if (!anchor || sanitizedItems.length === 0 || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      data-testid={testId}
      data-escape-layer
      data-overlay-managed="true"
      data-overlay-kind="context-menu"
      tabIndex={-1}
      className={cn(
        'fixed z-[10000] min-w-[184px] max-w-[280px] select-none friday-gba-menu friday-gba-step-enter p-2 text-popover-foreground outline-none',
      )}
      style={{ left: position.left, top: position.top }}
      onMouseDown={(event) => event.preventDefault()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {sanitizedItems.map((item, index) => {
        if (item.type === 'separator') {
          return (
            <div
              key={item.id}
              role="separator"
              className="mx-1.5 my-1 h-px bg-[var(--surface-hairline)]"
            />
          );
        }
        if (item.type === 'label') {
          return (
            <div
              key={item.id}
              role="presentation"
              className="truncate px-2.5 py-1 text-[11px] font-medium text-muted-foreground"
            >
              {item.label}
            </div>
          );
        }

        const isActive = activeIndex === index && !item.disabled;
        return (
          <button
            key={item.id}
            ref={(el) => {
              itemRefs.current[index] = el;
            }}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            data-menu-item-id={item.id}
            data-danger={item.danger ? 'true' : undefined}
            data-active={isActive ? 'true' : undefined}
            tabIndex={-1}
            onMouseEnter={() => {
              if (!item.disabled) {
                setActiveIndex(index);
              }
            }}
            onClick={() => triggerItem(item)}
            className={cn(
              'relative flex w-full items-center gap-2 py-1.5 pl-5 pr-2.5 text-left text-xs font-medium outline-none transition-colors',
              item.disabled
                ? 'cursor-not-allowed opacity-45'
                : item.danger
                  ? cn('text-destructive hover:bg-destructive/10 focus-visible:bg-destructive/10', isActive && 'bg-destructive/10')
                  : cn('text-popover-foreground hover:bg-[var(--gba-cta)] hover:text-foreground focus-visible:bg-[var(--gba-cta)]', isActive && 'bg-[var(--gba-cta)] text-foreground'),
            )}
            style={isActive ? { clipPath: 'var(--gba-cut-sm)' } : undefined}
          >
            {isActive && (
              <span
                aria-hidden="true"
                className="friday-gba-cursor absolute left-1.5 top-1/2 -translate-y-1/2"
              />
            )}
            {item.icon !== undefined && (
              <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center opacity-85">
                {item.icon}
              </span>
            )}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.shortcut && (
              <span className="ml-3 shrink-0 font-mono text-[10px] text-muted-foreground">
                {item.shortcut}
              </span>
            )}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

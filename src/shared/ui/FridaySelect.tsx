import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

import { isImeComposingEvent } from '@/shared/ui/imeGuard';
import { restoreFocusSafely, useOverlayLayer } from '@/shared/ui/overlayStack';

export type FridaySelectOption = {
  value: string;
  label: string;
  disabled?: boolean;
  /** Optional left-aligned thumbnail/icon rendered inside each option row and inside the selected trigger. */
  icon?: ReactNode;
  /** Optional group header (e.g. machine node/department); consecutive items sharing a group render under one header with a divider. */
  group?: string;
  /** Optional right-aligned subtle pill badge (e.g. role label like `工程全栈`). */
  badge?: string;
};

export type FridaySelectProps = {
  value: string;
  options: readonly FridaySelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  title?: string;
  placeholder?: string;
  disabled?: boolean;
  /** Visual trigger variant: `'default'` uses GBA bordered input; `'inline'` uses a borderless compact trigger for toolbars/status bars. */
  variant?: 'default' | 'inline';
  /** When true, automatically expands the portaled listbox on mount (e.g. one-click add-member picker). */
  defaultOpen?: boolean;
  size?: 'xs' | 'sm' | 'md' | 'lg'; // xs: h-6 text-[11px], sm: h-7 text-xs, md: h-8 text-xs, lg: h-10 text-[14px] (42px options)
  /** Optional upper bound (px) for the portaled menu before clamping to viewport space (default 280). Never override max-height via `!max-h-*` in menuClassName. */
  menuMaxHeight?: number;
  className?: string;
  menuClassName?: string;
  id?: string;
  'data-testid'?: string;
};

type MenuPlacement = {
  style: CSSProperties;
  placement: 'bottom' | 'top';
};

const SIZE_CLASSES: Record<NonNullable<FridaySelectProps['size']>, string> = {
  xs: 'h-6 gap-1 px-2 text-[11px]',
  sm: 'h-7 gap-1.5 px-2.5 text-xs',
  md: 'h-8 gap-1.5 px-2.5 text-xs',
  lg: 'h-10 gap-2 px-3 text-[14px]',
};

const OPTION_TEXT_CLASSES: Record<NonNullable<FridaySelectProps['size']>, string> = {
  xs: 'px-2 py-1 text-[11px]',
  sm: 'px-2.5 py-1.5 text-xs',
  md: 'px-2.5 py-1.5 text-xs',
  lg: 'min-h-[42px] px-3 py-2 text-[14px]',
};

const MENU_MAX_HEIGHT = 280;
const MENU_GAP = 4;
const VIEWPORT_MARGIN = 8;
/** Must sit above top-level modals (e.g. Settings z-[9999]) so portaled options are never occluded. */
const DEFAULT_SELECT_PORTAL_Z_INDEX = 10050;

function resolveSelectPortalZIndex(triggerEl: HTMLElement | null): number {
  if (!triggerEl || typeof window === 'undefined') {
    return DEFAULT_SELECT_PORTAL_Z_INDEX;
  }
  let highestAncestorZ = 0;
  let cursor: HTMLElement | null = triggerEl;
  while (cursor && cursor !== document.body && cursor !== document.documentElement) {
    const rawZ = window.getComputedStyle(cursor).zIndex || cursor.style.zIndex;
    const parsedZ = Number.parseInt(rawZ, 10);
    if (Number.isFinite(parsedZ) && parsedZ > highestAncestorZ) {
      highestAncestorZ = parsedZ;
    }
    cursor = cursor.parentElement;
  }
  return Math.max(DEFAULT_SELECT_PORTAL_Z_INDEX, highestAncestorZ + 50);
}

function computeMenuPlacement(
  triggerEl: HTMLElement | null,
  options: readonly FridaySelectOption[],
  size: NonNullable<FridaySelectProps['size']>,
  measuredContentHeight?: number,
  menuMaxHeight: number = MENU_MAX_HEIGHT,
  measuredContentWidth?: number,
): MenuPlacement {
  const hasRichContent = options.some((opt) => Boolean(opt.group || opt.badge || opt.icon));
  const preferredMinWidth = hasRichContent ? 236 : 96;
  const portalZIndex = resolveSelectPortalZIndex(triggerEl);
  const resolvedCap = Math.max(96, Math.round(menuMaxHeight));

  if (!triggerEl || typeof window === 'undefined') {
    return {
      placement: 'bottom',
      style: {
        position: 'fixed',
        top: 0,
        left: 0,
        minWidth: Math.max(120, preferredMinWidth),
        maxHeight: resolvedCap,
        zIndex: portalZIndex,
      },
    };
  }

  const rect = triggerEl.getBoundingClientRect();
  const viewportWidth = window.innerWidth || 1024;
  const viewportHeight = window.innerHeight || 768;
  let groupHeaderCount = 0;
  let prevGroup = '';
  for (const opt of options) {
    const grp = opt.group?.trim() || '';
    if (grp && grp !== prevGroup) {
      groupHeaderCount += 1;
    }
    prevGroup = grp;
  }
  const estimatedRowHeight = size === 'lg' ? 42 : 34;
  const naturalContentHeight =
    measuredContentHeight && measuredContentHeight > 0
      ? measuredContentHeight
      : Math.max(40, options.length * estimatedRowHeight + groupHeaderCount * 26 + 18);
  const desiredHeight = Math.min(resolvedCap, naturalContentHeight);

  const availableBelow = Math.max(0, viewportHeight - rect.bottom - MENU_GAP - VIEWPORT_MARGIN);
  const availableAbove = Math.max(0, rect.top - MENU_GAP - VIEWPORT_MARGIN);
  const shouldFlipUp = availableBelow < desiredHeight && availableAbove > availableBelow;

  const viewportMaxWidth = Math.max(120, viewportWidth - VIEWPORT_MARGIN * 2);
  const minWidth = Math.min(Math.max(rect.width, preferredMinWidth), viewportMaxWidth);
  const effectiveWidth = Math.min(
    viewportMaxWidth,
    Math.max(minWidth, measuredContentWidth && measuredContentWidth > 0 ? measuredContentWidth : minWidth),
  );
  const maxAllowedLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - VIEWPORT_MARGIN - effectiveWidth);
  const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, maxAllowedLeft));
  const maxWidth = Math.max(minWidth, viewportWidth - VIEWPORT_MARGIN - left);

  if (shouldFlipUp) {
    const bottom = Math.max(VIEWPORT_MARGIN, viewportHeight - rect.top + MENU_GAP);
    const maxViewportHeight = Math.max(48, viewportHeight - bottom - VIEWPORT_MARGIN);
    const maxHeight = Math.min(resolvedCap, maxViewportHeight);
    return {
      placement: 'top',
      style: {
        position: 'fixed',
        bottom,
        left,
        minWidth,
        maxWidth,
        maxHeight,
        zIndex: portalZIndex,
      },
    };
  }

  const top = Math.max(
    VIEWPORT_MARGIN,
    Math.min(rect.bottom + MENU_GAP, Math.max(VIEWPORT_MARGIN, viewportHeight - VIEWPORT_MARGIN - 48)),
  );
  const maxViewportHeight = Math.max(48, viewportHeight - top - VIEWPORT_MARGIN);
  const maxHeight = Math.min(resolvedCap, maxViewportHeight);
  return {
    placement: 'bottom',
    style: {
      position: 'fixed',
      top,
      left,
      minWidth,
      maxWidth,
      maxHeight,
      zIndex: portalZIndex,
    },
  };
}

function findNextEnabledIndex(
  options: readonly FridaySelectOption[],
  startIndex: number,
  step: 1 | -1,
): number {
  const len = options.length;
  if (len === 0) return -1;
  for (let offset = 1; offset <= len; offset += 1) {
    const nextIdx = (startIndex + step * offset + len) % len;
    if (!options[nextIdx]?.disabled) {
      return nextIdx;
    }
  }
  return -1;
}

/** Theme-adaptive custom dropdown replacing native OS `<select>`, portaled to `document.body` with auto-flip positioning and full keyboard navigation. */
export function FridaySelect({
  value,
  options,
  onChange,
  ariaLabel,
  title,
  placeholder = '请选择',
  disabled = false,
  variant = 'default',
  defaultOpen = false,
  size = 'sm',
  menuMaxHeight = MENU_MAX_HEIGHT,
  className = '',
  menuClassName = '',
  id,
  'data-testid': testId,
}: FridaySelectProps) {
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const shouldScrollHighlightedRef = useRef(Boolean(defaultOpen && !disabled));
  const [open, setOpen] = useState(() => Boolean(defaultOpen && !disabled));
  const [highlightedIndex, setHighlightedIndex] = useState(() => {
    if (!defaultOpen || disabled) return -1;
    const selIdx = options.findIndex((opt) => opt.value === value);
    return selIdx >= 0 && !options[selIdx]?.disabled
      ? selIdx
      : options.findIndex((opt) => !opt.disabled);
  });
  const [menuPlacement, setMenuPlacement] = useState<MenuPlacement>(() =>
    computeMenuPlacement(null, options, size, undefined, menuMaxHeight),
  );

  const selectedIndex = useMemo(
    () => options.findIndex((opt) => opt.value === value),
    [options, value],
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;

  const updatePosition = useCallback(() => {
    const menuEl = menuRef.current;
    const menuRect = menuEl?.getBoundingClientRect();
    const measuredContentHeight = menuEl
      ? Math.max(menuEl.scrollHeight, Math.ceil(menuRect?.height ?? 0))
      : undefined;
    let measuredContentWidth: number | undefined;
    if (menuEl) {
      const baseWidth = Math.max(menuEl.scrollWidth, Math.ceil(menuRect?.width ?? 0));
      let maxTruncatedOverflow = 0;
      const truncatedLabels = menuEl.querySelectorAll<HTMLElement>('[data-option-label="true"]');
      truncatedLabels.forEach((labelEl) => {
        const overflow = labelEl.scrollWidth - labelEl.clientWidth;
        if (overflow > maxTruncatedOverflow) {
          maxTruncatedOverflow = overflow;
        }
      });
      measuredContentWidth = baseWidth + maxTruncatedOverflow;
    }
    setMenuPlacement(
      computeMenuPlacement(
        triggerRef.current,
        options,
        size,
        measuredContentHeight,
        menuMaxHeight,
        measuredContentWidth,
      ),
    );
  }, [menuMaxHeight, options, size]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  // Keep keyboard-highlighted (or initially selected) option visible inside the menu container
  // by adjusting only `menuRef.current.scrollTop` (never calling `scrollIntoView` on outer scroll containers).
  useEffect(() => {
    if (!open || highlightedIndex < 0 || !shouldScrollHighlightedRef.current) return;
    shouldScrollHighlightedRef.current = false;
    const menuEl = menuRef.current;
    if (!menuEl) return;
    const optionEl = menuEl.querySelector<HTMLElement>(
      `[data-option-index="${highlightedIndex}"]`,
    );
    if (!optionEl) return;

    const menuRect = menuEl.getBoundingClientRect();
    const optionRect = optionEl.getBoundingClientRect();
    if (menuRect.height > 0 && optionRect.height > 0) {
      const edgePadding = 8;
      if (optionRect.top < menuRect.top + edgePadding) {
        menuEl.scrollTop = Math.max(0, menuEl.scrollTop - (menuRect.top + edgePadding - optionRect.top));
      } else if (optionRect.bottom > menuRect.bottom - edgePadding) {
        menuEl.scrollTop += optionRect.bottom - (menuRect.bottom - edgePadding);
      }
      return;
    }

    // Fallback when layout geometry is zeroed (e.g. jsdom unit tests with mocked offsetTop/clientHeight).
    const optTop = optionEl.offsetTop;
    const optBottom = optTop + optionEl.offsetHeight;
    if (optTop < menuEl.scrollTop) {
      menuEl.scrollTop = optTop;
    } else if (menuEl.clientHeight > 0 && optBottom > menuEl.scrollTop + menuEl.clientHeight) {
      menuEl.scrollTop = Math.max(0, optBottom - menuEl.clientHeight);
    }
  }, [highlightedIndex, open]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    setHighlightedIndex(-1);
    if (restoreFocus) {
      restoreFocusSafely(triggerRef.current);
    }
  }, []);

  useOverlayLayer({
    open,
    kind: 'select',
    closeOnEscape: true,
    onClose: () => closeMenu(true),
  });

  const openMenu = useCallback(() => {
    if (disabled) return;
    const initialIdx =
      selectedIndex >= 0 && !options[selectedIndex]?.disabled
        ? selectedIndex
        : options.findIndex((opt) => !opt.disabled);
    shouldScrollHighlightedRef.current = true;
    setMenuPlacement(computeMenuPlacement(triggerRef.current, options, size, undefined, menuMaxHeight));
    setHighlightedIndex(initialIdx);
    setOpen(true);
  }, [disabled, menuMaxHeight, options, selectedIndex, size]);

  const selectOptionAt = useCallback(
    (index: number) => {
      const option = options[index];
      if (!option || option.disabled) return;
      onChange(option.value);
      closeMenu(true);
    },
    [closeMenu, onChange, options],
  );

  useEffect(() => {
    if (!open) return undefined;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      closeMenu(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || isImeComposingEvent(event)) {
        return;
      }
      if (event.key === 'Tab') {
        closeMenu(false);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        shouldScrollHighlightedRef.current = true;
        setHighlightedIndex((prev) =>
          findNextEnabledIndex(options, prev < 0 ? selectedIndex : prev, 1),
        );
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        shouldScrollHighlightedRef.current = true;
        setHighlightedIndex((prev) =>
          findNextEnabledIndex(options, prev < 0 ? (selectedIndex >= 0 ? selectedIndex : 0) : prev, -1),
        );
        return;
      }
      if (event.key === 'Home') {
        event.preventDefault();
        shouldScrollHighlightedRef.current = true;
        const firstIdx = options.findIndex((opt) => !opt.disabled);
        setHighlightedIndex(firstIdx);
        return;
      }
      if (event.key === 'End') {
        event.preventDefault();
        shouldScrollHighlightedRef.current = true;
        for (let idx = options.length - 1; idx >= 0; idx -= 1) {
          if (!options[idx]?.disabled) {
            setHighlightedIndex(idx);
            break;
          }
        }
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        if (highlightedIndex >= 0) {
          selectOptionAt(highlightedIndex);
        } else {
          closeMenu(true);
        }
      }
    };

    const handleViewportChange = (event: Event) => {
      if (event.target === menuRef.current) return;
      updatePosition();
    };

    const rafId = typeof window !== 'undefined'
      ? window.requestAnimationFrame(() => updatePosition())
      : null;

    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);

    return () => {
      if (rafId !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafId);
      }
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [closeMenu, highlightedIndex, open, options, selectOptionAt, selectedIndex, updatePosition]);

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled || open) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      openMenu();
    }
  };

  const menuNode = open && typeof document !== 'undefined'
    ? createPortal(
      <div
        ref={menuRef}
        id={listboxId}
        role="listbox"
        aria-label={ariaLabel}
        data-escape-layer="friday-select"
        data-overlay-managed="true"
        data-overlay-kind="select"
        data-testid={testId ? `${testId}-menu` : undefined}
        data-placement={menuPlacement.placement}
        style={menuPlacement.style}
        className={`overflow-x-hidden overflow-y-auto friday-gba-menu friday-gba-step-enter p-2 text-popover-foreground ${menuClassName}`}
      >
        {options.length === 0 ? (
          <div className="px-2.5 py-1.5 text-xs text-muted-foreground">暂无可选项</div>
        ) : (
          options.map((option, index) => {
            const isSelected = option.value === value;
            const isHighlighted = index === highlightedIndex;
            const groupLabel = option.group?.trim() || '';
            const prevGroupLabel = index > 0 ? (options[index - 1]?.group?.trim() || '') : '';
            const showGroupHeader = Boolean(groupLabel && groupLabel !== prevGroupLabel);
            const badgeText = option.badge?.trim() || '';
            return (
              <div key={option.value} role="none">
                {showGroupHeader && (
                  <div
                    role="presentation"
                    data-select-group={groupLabel}
                    className={`select-none px-2.5 pb-1 text-[10px] font-semibold tracking-wide text-muted-foreground/85 ${
                      index > 0 ? 'mt-1 border-t border-[var(--surface-hairline)] pt-1.5' : 'pt-1'
                    }`}
                  >
                    {groupLabel}
                  </div>
                )}
                <button
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={option.disabled || undefined}
                  disabled={option.disabled}
                  data-option-index={index}
                  data-option-value={option.value}
                  data-highlighted={isHighlighted ? 'true' : 'false'}
                  data-testid={testId ? `${testId}-option-${option.value}` : undefined}
                  onMouseEnter={() => {
                    if (!option.disabled) {
                      shouldScrollHighlightedRef.current = false;
                      setHighlightedIndex(index);
                    }
                  }}
                  onMouseDown={(event) => {
                    // Prevent trigger blur before click commits selection.
                    event.preventDefault();
                  }}
                  onClick={() => selectOptionAt(index)}
                  className={`relative flex w-full items-center justify-between gap-2 pl-5 pr-2.5 text-left transition-colors ${OPTION_TEXT_CLASSES[size]} ${
                    option.disabled
                      ? 'cursor-not-allowed text-muted-foreground/50'
                      : isSelected
                        ? 'bg-[var(--gba-cta)] font-medium text-primary'
                        : isHighlighted
                          ? 'bg-[var(--gba-cta)] text-foreground'
                          : 'text-popover-foreground hover:bg-[var(--gba-cta)]'
                  }`}
                  style={isSelected || isHighlighted ? { clipPath: 'var(--gba-cut-sm)' } : undefined}
                >
                  {(isHighlighted || (isSelected && highlightedIndex < 0)) && !option.disabled && (
                    <span
                      aria-hidden="true"
                      className="friday-gba-cursor absolute left-1.5 top-1/2 -translate-y-1/2"
                    />
                  )}
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    {option.icon && (
                      <span
                        data-option-icon="true"
                        aria-hidden="true"
                        className="inline-flex shrink-0 items-center"
                      >
                        {option.icon}
                      </span>
                    )}
                    <span data-option-label="true" className="min-w-0 flex-1 truncate">
                      {option.label}
                    </span>
                  </span>
                  {(badgeText || isSelected) && (
                    <span className="flex shrink-0 items-center gap-1.5">
                      {badgeText && (
                        <span
                          data-option-badge={badgeText}
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-normal leading-none ${
                            isSelected
                              ? 'bg-primary/15 text-primary'
                              : 'bg-[var(--surface-hover)] text-muted-foreground dark:bg-[var(--surface-bubble)]'
                          }`}
                        >
                          {badgeText}
                        </span>
                      )}
                      {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
                    </span>
                  )}
                </button>
              </div>
            );
          })
        )}
      </div>,
      document.body,
    )
    : null;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        title={title}
        data-testid={testId}
        data-value={value}
        disabled={disabled}
        onClick={() => {
          if (open) {
            closeMenu(false);
          } else {
            openMenu();
          }
        }}
        onKeyDown={handleTriggerKeyDown}
        className={
          variant === 'inline'
            ? `inline-flex items-center justify-between gap-1 rounded-[2px] bg-transparent px-1 py-0.5 font-medium text-foreground transition-colors ${open ? 'bg-[var(--surface-hover)]' : 'hover:bg-[var(--surface-hover)]'} focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:bg-transparent ${className}`
            : `inline-flex items-center justify-between friday-gba-input font-medium text-foreground transition-colors ${open ? '' : 'hover:bg-[var(--surface-hover)]'} disabled:cursor-not-allowed disabled:opacity-50 ${SIZE_CLASSES[size]} ${className}`
        }
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {selectedOption?.icon && (
            <span
              data-trigger-icon="true"
              aria-hidden="true"
              className="inline-flex shrink-0 items-center"
            >
              {selectedOption.icon}
            </span>
          )}
          <span className={`truncate ${selectedOption ? '' : 'text-muted-foreground'}`}>
            {selectedOption ? selectedOption.label : placeholder}
          </span>
        </span>
        <ChevronDown
          aria-hidden="true"
          className={`${variant === 'inline' ? 'h-3 w-3 opacity-70' : 'h-3.5 w-3.5'} shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {menuNode}
    </>
  );
}

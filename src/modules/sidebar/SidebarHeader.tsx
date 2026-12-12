import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';

import FridayBrandLogo from '@/modules/sidebar/FridayBrandLogo';
import { Input, PixelChevronsLeftIcon, PixelCloseIcon, PixelSearchIcon } from '@/shared/ui';

type SidebarHeaderProps = {
  isPWA: boolean;
  isMobile: boolean;
  isLoading: boolean;
  projectsCount: number;
  searchFilter: string;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  onCreateProject?: () => void;
  onCollapseSidebar?: () => void;
  /** Optional compact control rendered on the right of the 40px top brand bar (e.g. machine switcher). */
  headerRightSlot?: ReactNode;
  /** Optional segmented switcher slot rendered directly below the 40px FRIDAY top bar. */
  modeSwitcher?: ReactNode;
  /** Placeholder shown when the collapsible search input is expanded. */
  searchPlaceholder?: string;
  /** Controls whether the toggleable search bar is currently expanded. */
  searchExpanded?: boolean;
  /** Called when the user toggles or dismisses the collapsible search bar. */
  onSearchExpandedChange?: (expanded: boolean) => void;
  /** Legacy flag; when false hides search toggle completely. */
  showSearch?: boolean;
  /** When provided (desktop minimalist drawer header), shows view title + pixel node badge instead of full brand mark. */
  drawerTitle?: string;
  /** Subtle pixel node tag displayed beside drawerTitle (e.g. "MAC" / "WIN"). */
  drawerNodeBadge?: string;
  /** Controls whether the compact inline search magnifier button renders inside the drawer header. */
  showSearchToggleButton?: boolean;
  /** When true (desktop Chat mode), renders a permanent rounded search capsule below the header without stealing focus on mount. */
  alwaysShowSearchCapsule?: boolean;
  /** Optional subtle keyboard shortcut hint displayed inside the empty search capsule (e.g. "⌘K"). */
  searchShortcutHint?: string;
  /** When true, omits the bottom hairline on the top bar so the title flows cleanly into the search capsule. */
  hideTopBarBorder?: boolean;
  /** Set true when an outer desktop shell (ProjectSidebarRegion) owns the global "/" shortcut so collapsed state can auto-expand. */
  disableGlobalSearchShortcut?: boolean;
  t: TFunction;
};

/** Rendered by SidebarContent at the top of the panel: minimalist header, optional mode switcher, and capsule/on-demand search. */
export default function SidebarHeader({
  isPWA,
  isMobile,
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  onCollapseSidebar,
  headerRightSlot,
  modeSwitcher,
  searchPlaceholder = '搜索任务 / 会话…',
  searchExpanded = false,
  onSearchExpandedChange,
  showSearch = true,
  drawerTitle,
  drawerNodeBadge,
  showSearchToggleButton = true,
  alwaysShowSearchCapsule = false,
  searchShortcutHint,
  hideTopBarBorder = false,
  disableGlobalSearchShortcut = false,
  t,
}: SidebarHeaderProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const hasActiveSearchQuery = searchFilter.trim().length > 0;
  const isSearchVisible =
    showSearch
    && (alwaysShowSearchCapsule
      || searchExpanded
      || (onSearchExpandedChange === undefined && hasActiveSearchQuery));

  useEffect(() => {
    if (!isSearchVisible) return;
    if (alwaysShowSearchCapsule && !searchExpanded) return;
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, [alwaysShowSearchCapsule, isSearchVisible, searchExpanded]);

  // Global "/" shortcut focuses sidebar search cleanly without hijacking terminal, dialogs, or form inputs.
  // Cmd/Ctrl+K is intentionally reserved exclusively for global CommandPalette (v3.4.0 D-P0-1).
  useEffect(() => {
    if (!showSearch || disableGlobalSearchShortcut || (!onSearchExpandedChange && !alwaysShowSearchCapsule)) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const insideXterm = Boolean(typeof target?.closest === 'function' && target.closest('.xterm'));
      const insideDialog = Boolean(typeof target?.closest === 'function' && target.closest('[role="dialog"]'));
      const isEditable = Boolean(
        target
        && (target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.tagName === 'SELECT'
          || target.isContentEditable),
      );
      if (isEditable || insideXterm || insideDialog) {
        return;
      }
      event.preventDefault();
      if (alwaysShowSearchCapsule) {
        inputRef.current?.focus();
      } else {
        onSearchExpandedChange?.(true);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [alwaysShowSearchCapsule, disableGlobalSearchShortcut, onSearchExpandedChange, showSearch]);

  const handleToggleSearch = () => {
    if (!onSearchExpandedChange) return;
    onSearchExpandedChange(!searchExpanded);
  };

  return (
    <div className="flex-shrink-0">
      <div
        data-testid="sidebar-brand-bar"
        className={`flex h-11 items-center justify-between gap-2 px-3 ${
          hideTopBarBorder ? '' : 'border-b border-[var(--surface-hairline)]'
        }`}
        style={isPWA && isMobile ? { paddingTop: '16px', height: '56px' } : undefined}
      >
        {drawerTitle ? (
          <div data-testid="sidebar-drawer-title" className="flex min-w-0 items-center gap-1.5">
            <h1 className="truncate text-[14px] font-semibold tracking-tight text-foreground">
              {drawerTitle}
            </h1>
            {drawerNodeBadge && (
              <span
                data-testid="sidebar-drawer-node-badge"
                className="font-pixel shrink-0 rounded-[2px] bg-muted/60 px-1 py-0.5 text-[9px] leading-none text-muted-foreground"
              >
                {drawerNodeBadge}
              </span>
            )}
          </div>
        ) : (
          <h1 className="flex min-w-0 items-center">
            <FridayBrandLogo />
          </h1>
        )}

        <div className="flex shrink-0 items-center gap-0.5">
          {headerRightSlot}
          {showSearch && showSearchToggleButton && onSearchExpandedChange && (
            <button
              type="button"
              data-testid="sidebar-inline-search-toggle"
              aria-label="搜索"
              aria-expanded={isSearchVisible}
              title="搜索 (/)"
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleToggleSearch}
              className={`relative flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                isSearchVisible || hasActiveSearchQuery
                  ? 'bg-primary/15 text-primary'
                  : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
            >
              <PixelSearchIcon className="h-3.5 w-3.5" />
              {hasActiveSearchQuery && (
                <span
                  data-testid="sidebar-search-active-dot"
                  aria-hidden="true"
                  className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-primary"
                />
              )}
            </button>
          )}
          {!isMobile && Boolean(onCollapseSidebar) && (
            <button
              type="button"
              data-testid="sidebar-header-collapse-button"
              aria-label="收起侧边栏"
              title="收起列表"
              onClick={onCollapseSidebar}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <PixelChevronsLeftIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {(modeSwitcher || isSearchVisible) && (
        <div className={hideTopBarBorder ? 'px-2.5 pb-2 pt-0.5' : 'px-2.5 pb-1.5 pt-2'}>
          {modeSwitcher && <div>{modeSwitcher}</div>}

          {isSearchVisible && (
            <div data-testid="sidebar-search-bar" className={modeSwitcher ? 'mt-2' : ''}>
              <div className="relative">
                <PixelSearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/55" />
                <Input
                  ref={inputRef}
                  type="text"
                  aria-label="侧栏搜索"
                  placeholder={searchPlaceholder}
                  value={searchFilter}
                  onChange={(event) => onSearchFilterChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      if (alwaysShowSearchCapsule && searchFilter.trim()) {
                        onClearSearchFilter();
                      }
                      onSearchExpandedChange?.(false);
                      inputRef.current?.blur();
                    }
                  }}
                  onBlur={() => {
                    if (alwaysShowSearchCapsule || !searchFilter.trim()) {
                      onSearchExpandedChange?.(false);
                    }
                  }}
                  className={`h-8 rounded-lg border-0 bg-[var(--surface-bubble)] pl-8 text-xs text-foreground shadow-none transition-colors placeholder:text-muted-foreground/55 focus-visible:ring-1 focus-visible:ring-primary/30 focus-visible:ring-offset-0 ${
                    searchFilter ? 'pr-7' : searchShortcutHint ? 'pr-11' : 'pr-3'
                  }`}
                />
                {searchFilter ? (
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      onClearSearchFilter();
                      inputRef.current?.focus();
                    }}
                    aria-label={t('tooltips.clearSearch')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-0.5 hover:bg-[var(--surface-hover)]"
                  >
                    <PixelCloseIcon className="h-3 w-3 text-muted-foreground" />
                  </button>
                ) : searchShortcutHint ? (
                  <kbd
                    data-testid="sidebar-search-shortcut-hint"
                    aria-hidden="true"
                    className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded px-1 py-0.5 font-sans text-[10px] font-medium text-muted-foreground/50"
                  >
                    {searchShortcutHint}
                  </kbd>
                ) : null}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

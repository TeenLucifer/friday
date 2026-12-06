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
  /** Set true when an outer desktop shell (ProjectSidebarRegion) owns the global "/" shortcut so collapsed state can auto-expand. */
  disableGlobalSearchShortcut?: boolean;
  t: TFunction;
};

/** Rendered by SidebarContent at the top of the panel: 40px header (aligned with Dockview), optional mode switcher, and on-demand search. */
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
  disableGlobalSearchShortcut = false,
  t,
}: SidebarHeaderProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const hasActiveSearchQuery = searchFilter.trim().length > 0;
  const isSearchVisible = showSearch && (searchExpanded || (onSearchExpandedChange === undefined && hasActiveSearchQuery));

  useEffect(() => {
    if (!isSearchVisible) return;
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, [isSearchVisible]);

  // Global "/" shortcut opens sidebar search when focus is not in an editable field or terminal.
  useEffect(() => {
    if (!showSearch || !onSearchExpandedChange || disableGlobalSearchShortcut) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.tagName === 'SELECT'
          || target.isContentEditable
          || Boolean(typeof target.closest === 'function' && target.closest('.xterm')))
      ) {
        return;
      }
      event.preventDefault();
      onSearchExpandedChange(true);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [disableGlobalSearchShortcut, onSearchExpandedChange, showSearch]);

  const handleToggleSearch = () => {
    if (!onSearchExpandedChange) return;
    onSearchExpandedChange(!searchExpanded);
  };

  return (
    <div className="flex-shrink-0">
      <div
        data-testid="sidebar-brand-bar"
        className="flex h-10 items-center justify-between gap-2 border-b border-border/70 px-3"
        style={isPWA && isMobile ? { paddingTop: '16px', height: '56px' } : undefined}
      >
        {drawerTitle ? (
          <div data-testid="sidebar-drawer-title" className="flex min-w-0 items-center gap-1.5">
            <h1 className="truncate text-[13px] font-semibold tracking-tight text-foreground">
              {drawerTitle}
            </h1>
            {drawerNodeBadge && (
              <span
                data-testid="sidebar-drawer-node-badge"
                className="font-pixel shrink-0 rounded-[2px] border border-border/60 bg-muted/60 px-1 py-0.5 text-[9px] leading-none text-muted-foreground"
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

        <div className="flex shrink-0 items-center gap-1">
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
              className={`relative flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                isSearchVisible || hasActiveSearchQuery
                  ? 'bg-primary/15 text-primary'
                  : 'text-muted-foreground hover:bg-accent/80 hover:text-foreground'
              }`}
            >
              <PixelSearchIcon className="h-3.5 w-3.5" />
              {hasActiveSearchQuery && (
                <span
                  data-testid="sidebar-search-active-dot"
                  aria-hidden="true"
                  className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-[1px] bg-primary"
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
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground"
            >
              <PixelChevronsLeftIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {(modeSwitcher || isSearchVisible) && (
        <div className="px-2.5 pb-1.5 pt-2.5">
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
                      onSearchExpandedChange?.(false);
                      inputRef.current?.blur();
                    }
                  }}
                  onBlur={() => {
                    if (!searchFilter.trim()) {
                      onSearchExpandedChange?.(false);
                    }
                  }}
                  className="nav-search-input h-7 rounded-lg border-0 pl-8 pr-7 text-xs transition-all duration-200 placeholder:text-muted-foreground/50 focus-visible:ring-0 focus-visible:ring-offset-0"
                />
                {searchFilter && (
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      onClearSearchFilter();
                      inputRef.current?.focus();
                    }}
                    aria-label={t('tooltips.clearSearch')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-0.5 hover:bg-accent"
                  >
                    <PixelCloseIcon className="h-3 w-3 text-muted-foreground" />
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

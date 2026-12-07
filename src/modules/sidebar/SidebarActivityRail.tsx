import { memo, useState } from 'react';

import { PokedexModal } from '@/modules/agents';
import { useGroupChatOptional } from '@/modules/group-chat';
import SidebarNodeSwitcherMenu from '@/modules/sidebar/SidebarNodeSwitcherMenu';
import {
  PixelChatIcon,
  PixelChevronsRightIcon,
  PixelPokedexIcon,
  PixelQuotaIcon,
  PixelTaskIcon,
  PixelTerminalIcon,
  PixelUsersIcon,
} from '@/shared/ui';

export type SidebarMode = 'chat' | 'agents' | 'tasks';
export type ActiveRailItem = 'pokedex' | 'quota' | 'chat' | 'agents' | 'tasks' | null;

/** Normalizes any persisted/legacy Activity Rail tab value (`kanban`, `projects`, etc.) onto the canonical 3-mode union. */
export function normalizeSidebarMode(raw: unknown): SidebarMode {
  if (raw === 'chat') return 'chat';
  if (raw === 'agents') return 'agents';
  return 'tasks';
}

/**
 * Resolves the single mutually-exclusive active icon on the left Activity Rail:
 * 1. Open Pokédex modal exclusively highlights `pokedex`.
 * 2. Active `quota-board` Dockview tab exclusively highlights `quota`.
 * 3. Expanded drawer highlights its active drawer mode (`chat` / `agents` / `tasks`).
 * 4. Collapsed drawer mirrors the active primary workspace panel (`groupChat` / `team-board` / `kanban`);
 *    on `terminal` / `file` / `home` / `null` with drawer collapsed, zero icons are highlighted.
 */
export function resolveActiveRailItem({
  pokedexOpen,
  activeDockPanel,
  sidebarVisible,
  sidebarMode,
  hasGroupChat = true,
}: {
  pokedexOpen: boolean;
  activeDockPanel: string | null;
  sidebarVisible: boolean;
  sidebarMode: SidebarMode | string;
  hasGroupChat?: boolean;
}): ActiveRailItem {
  if (pokedexOpen) return 'pokedex';
  if (activeDockPanel === 'quota-board') return 'quota';

  if (sidebarVisible) {
    const normalized = normalizeSidebarMode(sidebarMode);
    return !hasGroupChat && normalized === 'chat' ? 'tasks' : normalized;
  }

  if (activeDockPanel === 'groupChat' && hasGroupChat) return 'chat';
  if (activeDockPanel === 'team-board') return 'agents';
  if (activeDockPanel === 'kanban') return 'tasks';
  return null;
}

export type SidebarActivityRailProps = {
  activeMode: SidebarMode | string;
  sidebarVisible: boolean;
  activeDockPanel?: string | null;
  lowestQuotaPercent?: number | null;
  onSelectMode: (mode: SidebarMode) => void;
  onOpenKanban?: () => void;
  onOpenQuotaBoard?: () => void;
  onNewTerminal: () => void;
  onToggleSidebar: () => void;
};

/**
 * VS Code-inspired permanent 44px desktop pixel Activity Rail docked at the far left edge:
 * - Top 40px unified FRIDAY pixel Poké Ball brand mark & Node Switcher aligned flush with drawer & Dockview headers.
 * - Upper 4-icon navigation: Chat (with pixel unread badge), Team (Agents), Projects (auto-opens Kanban), New Terminal.
 * - Lower utility: Collapsed-state Expand drawer toggle (`>>`).
 */
function SidebarActivityRail({
  activeMode,
  sidebarVisible,
  activeDockPanel = null,
  lowestQuotaPercent = null,
  onSelectMode,
  onOpenKanban,
  onOpenQuotaBoard,
  onNewTerminal,
  onToggleSidebar,
}: SidebarActivityRailProps) {
  const groupChat = useGroupChatOptional();
  const [pokedexOpen, setPokedexOpen] = useState(false);
  const normalizedMode = normalizeSidebarMode(activeMode);
  const totalUnread = groupChat?.totalUnreadCount ?? 0;
  const activeRailItem = resolveActiveRailItem({
    pokedexOpen,
    activeDockPanel,
    sidebarVisible,
    sidebarMode: normalizedMode,
    hasGroupChat: Boolean(groupChat),
  });
  const isChatActive = activeRailItem === 'chat';
  const isAgentsActive = activeRailItem === 'agents';
  const isTasksActive = activeRailItem === 'tasks';
  const isQuotaActive = activeRailItem === 'quota';
  const isPokedexActive = activeRailItem === 'pokedex';
  const isQuotaLow = typeof lowestQuotaPercent === 'number'
    && Number.isFinite(lowestQuotaPercent)
    && lowestQuotaPercent <= 20;
  const isQuotaCritical = isQuotaLow && lowestQuotaPercent < 10;
  const quotaTitle = isQuotaLow
    ? `额度（最低剩余 ${Math.max(0, Math.round(lowestQuotaPercent))}%）`
    : '额度';

  return (
    <>
      <nav
        data-testid="sidebar-activity-rail"
      aria-label="主导航栏"
      className="relative z-20 flex h-full w-11 shrink-0 select-none flex-col items-center border-r border-border/50 bg-background/95"
    >
      {/* Top 40px unified FRIDAY Poké Ball brand mark + Node Switcher flush with drawer header and Dockview tab bar */}
      <SidebarNodeSwitcherMenu variant="rail-brand" />

      <div aria-hidden="true" className="friday-pixel-divider shrink-0" />

      {/* Upper main navigation icons */}
      <div className="flex w-full flex-1 flex-col items-center gap-1 py-2">
        {groupChat && (
          <button
            type="button"
            data-testid="rail-mode-chat"
            aria-label="聊天"
            aria-pressed={isChatActive}
            title="聊天"
            onClick={() => {
              setPokedexOpen(false);
              onSelectMode('chat');
            }}
            className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
              isChatActive
                ? 'bg-accent/70 text-foreground'
                : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
            }`}
          >
            {isChatActive && (
              <span
                aria-hidden="true"
                data-testid="rail-active-bar-chat"
                className="absolute inset-y-1.5 -left-1 w-0.5 bg-primary"
              />
            )}
            <PixelChatIcon className="h-4 w-4" />
            {totalUnread > 0 && (
              <span
                data-testid="rail-chat-unread-badge"
                className="font-pixel absolute right-0.5 top-0.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-[2px] bg-red-500 px-0.5 text-[8px] font-semibold tabular-nums leading-none text-white"
              >
                {totalUnread > 99 ? '99+' : totalUnread}
              </span>
            )}
          </button>
        )}

        <button
          type="button"
          data-testid="rail-mode-agents"
          aria-label="团队"
          aria-pressed={isAgentsActive}
          title="团队"
          onClick={() => {
            setPokedexOpen(false);
            onSelectMode('agents');
          }}
          className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
            isAgentsActive
              ? 'bg-accent/70 text-foreground'
              : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
          }`}
        >
          {isAgentsActive && (
            <span
              aria-hidden="true"
              data-testid="rail-active-bar-agents"
              className="absolute inset-y-1.5 -left-1 w-0.5 bg-primary"
            />
          )}
          <PixelUsersIcon className="h-4 w-4" />
        </button>

        <button
          type="button"
          data-testid="rail-mode-tasks"
          aria-label="项目"
          aria-pressed={isTasksActive}
          title="项目与看板"
          onClick={() => {
            const shouldFocusKanban = !isTasksActive;
            setPokedexOpen(false);
            onSelectMode('tasks');
            if (shouldFocusKanban) {
              onOpenKanban?.();
            }
          }}
          className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
            isTasksActive
              ? 'bg-accent/70 text-foreground'
              : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
          }`}
        >
          {isTasksActive && (
            <span
              aria-hidden="true"
              data-testid="rail-active-bar-tasks"
              className="absolute inset-y-1.5 -left-1 w-0.5 bg-primary"
            />
          )}
          <PixelTaskIcon className="h-4 w-4" />
        </button>

        <button
          type="button"
          data-testid="rail-mode-quota"
          aria-label="额度"
          aria-pressed={isQuotaActive}
          title={quotaTitle}
          onClick={() => {
            setPokedexOpen(false);
            onOpenQuotaBoard?.();
          }}
          className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
            isQuotaActive
              ? 'bg-accent/70 text-foreground'
              : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
          }`}
        >
          {isQuotaActive && (
            <span
              aria-hidden="true"
              data-testid="rail-active-bar-quota"
              className="absolute inset-y-1.5 -left-1 w-0.5 bg-primary"
            />
          )}
          <PixelQuotaIcon className="h-4 w-4" />
          {isQuotaLow && (
            <span
              aria-hidden="true"
              data-testid="rail-quota-alert-dot"
              data-severity={isQuotaCritical ? 'critical' : 'warning'}
              className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ring-1 ring-background ${
                isQuotaCritical ? 'bg-rose-500' : 'bg-amber-500'
              }`}
            />
          )}
        </button>

        <button
          type="button"
          data-testid="rail-new-terminal"
          aria-label="新建终端"
          title="新建终端 (Ctrl+`)"
          onClick={onNewTerminal}
          className="relative flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
        >
          <PixelTerminalIcon className="h-4 w-4" />
        </button>

        <button
          type="button"
          data-testid="rail-open-pokedex"
          aria-label="精灵图鉴"
          aria-pressed={isPokedexActive}
          title="精灵图鉴"
          onClick={() => setPokedexOpen((prev) => !prev)}
          className={`relative flex h-9 w-9 items-center justify-center rounded-md transition-colors ${
            isPokedexActive
              ? 'bg-accent/70 text-foreground'
              : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
          }`}
        >
          {isPokedexActive && (
            <span
              aria-hidden="true"
              data-testid="rail-active-bar-pokedex"
              className="absolute inset-y-1.5 -left-1 w-0.5 bg-primary"
            />
          )}
          <PixelPokedexIcon className="h-4 w-4" />
        </button>
      </div>

      {/* Collapsed-state drawer expand utility */}
      {!sidebarVisible && (
        <>
          <div aria-hidden="true" className="friday-pixel-divider shrink-0" />
          <div className="flex w-full shrink-0 flex-col items-center py-2">
            <button
              type="button"
              data-testid="rail-toggle-sidebar"
              aria-label="展开侧边栏"
              title="展开侧边栏 (⌘B)"
              onClick={onToggleSidebar}
              className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
            >
              <PixelChevronsRightIcon className="h-4 w-4" />
            </button>
          </div>
        </>
      )}
      </nav>

      {pokedexOpen && <PokedexModal open onClose={() => setPokedexOpen(false)} />}
    </>
  );
}

export default memo(SidebarActivityRail);

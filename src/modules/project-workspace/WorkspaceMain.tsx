import React, { useCallback, useMemo, type MouseEvent as ReactMouseEvent } from 'react';
import {
  DockviewReact,
  themeDracula,
  themeLight,
  type IDockviewPanelHeaderProps,
} from 'dockview-react';

import { GroupChatToggleButton } from '@/modules/group-chat';
import { useDockviewPanelManager } from '@/modules/project-workspace/hooks/useDockviewPanelManager';
import { useWorkspaceTerminalLaunch } from '@/modules/project-workspace/hooks/useWorkspaceTerminalLaunch';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import {
  buildDockTabContextMenuItems,
  DockActionsProvider,
  DockHeaderActions,
  DockWatermark,
  FileDockPanel,
  GroupChatDockPanel,
  KanbanDockPanel,
  PokedexBoardDockPanel,
  PokedexBoardDockTab,
  QuotaBoardDockPanel,
  QuotaBoardDockTab,
  TerminalDockPanel,
  WorkspaceDefaultDockTab,
} from '@/modules/project-workspace/WorkspaceDockPanels';
import '@/modules/project-workspace/workspaceDock.css';
import { useTheme } from '@/shared/context/ThemeContext';
import type {
  Project,
  ProjectSession,
  SettingsMainTab,
} from '@/shared/types';
import { AppContextMenu, useContextMenu } from '@/shared/ui';

type WorkspaceMainProps = {
  projects?: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  isMobile: boolean;
  onMenuClick: () => void;
  isLoading: boolean;
  onShowSettings: (tab?: SettingsMainTab) => void;
  newSessionTrigger: number;
  sessionSelectTrigger?: number;
  onProjectSelect: (project: Project) => void;
  onDockSessionFocus?: (project: Project, session: ProjectSession) => void;
  onProjectsRefresh: () => void;
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

const DOCK_COMPONENTS = {
  kanban: KanbanDockPanel,
  'quota-board': QuotaBoardDockPanel,
  'pokedex-board': PokedexBoardDockPanel,
  groupChat: GroupChatDockPanel,
  terminal: TerminalDockPanel,
  file: FileDockPanel,
};

const DOCK_TAB_COMPONENTS = {
  'quota-board': QuotaBoardDockTab,
  'pokedex-board': PokedexBoardDockTab,
};

const EMPTY_PROJECTS: Project[] = [];

/** Rendered by ProjectMainRegion to provide a freely splittable dockview canvas of Kanban, terminals and file previews. */
function WorkspaceMain({
  projects = EMPTY_PROJECTS,
  selectedProject,
  selectedSession,
  isMobile,
  onMenuClick,
  onShowSettings,
  newSessionTrigger,
  sessionSelectTrigger = 0,
  onDockSessionFocus,
}: WorkspaceMainProps) {
  const { isDarkMode } = useTheme();

  const manager = useDockviewPanelManager({
    projects,
    selectedProject,
    selectedSession,
    newSessionTrigger,
    sessionSelectTrigger,
    onDockSessionFocus,
  });

  const { openNewTerminal, handleDockReady } = useWorkspaceTerminalLaunch({
    manager,
    selectedProject,
    selectedSession,
    newSessionTrigger,
    sessionSelectTrigger,
    onShowSettings,
  });

  const {
    openKanban,
    openQuotaBoard,
    openPokedexBoard,
    openGroupChat,
  } = manager;

  const tabContextMenu = useContextMenu<{
    api: IDockviewPanelHeaderProps['api'];
    containerApi: IDockviewPanelHeaderProps['containerApi'];
  }>();
  const openTabMenu = tabContextMenu.open;
  const openTabContextMenu = useCallback(
    (
      event: ReactMouseEvent<HTMLElement>,
      api: IDockviewPanelHeaderProps['api'],
      containerApi: IDockviewPanelHeaderProps['containerApi'],
    ) => {
      openTabMenu(event, { api, containerApi });
    },
    [openTabMenu],
  );

  const tabContextMenuItems = useMemo(
    () =>
      tabContextMenu.state
        ? buildDockTabContextMenuItems(tabContextMenu.state.data.api, tabContextMenu.state.data.containerApi)
        : [],
    [tabContextMenu.state],
  );

  const dockActions = useMemo(
    () => ({
      isMobile,
      openKanban,
      openQuotaBoard,
      openPokedexBoard,
      openGroupChat,
      openTabContextMenu,
      openNewTerminal,
    }),
    [isMobile, openGroupChat, openKanban, openNewTerminal, openPokedexBoard, openQuotaBoard, openTabContextMenu],
  );

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-background">
      {isMobile && (
        <div
          data-testid="mobile-workspace-topbar"
          className="flex h-10 shrink-0 items-center justify-between border-b border-border bg-card px-2"
        >
          <MobileMenuButton onMenuClick={onMenuClick} />
          <span className="truncate px-2 text-xs font-medium text-foreground">
            {selectedProject?.displayName ?? '工作台'}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="mobile-topbar-workbench"
              aria-label="打开工作台"
              className="rounded-md border border-border px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent"
              onClick={openKanban}
            >
              工作台
            </button>
            <button
              type="button"
              data-testid="mobile-topbar-terminal"
              className="rounded-md border border-border px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent"
              onClick={() => openNewTerminal({ direction: 'within', isPlainShell: true })}
            >
              + 终端
            </button>
            <GroupChatToggleButton compact onOpen={openGroupChat} />
          </div>
        </div>
      )}

      <div
        data-testid="workspace-dockview-container"
        data-mobile={isMobile ? 'true' : 'false'}
        className={`workspace-dockview min-h-0 flex-1 overflow-hidden${isMobile ? ' workspace-dockview-mobile' : ''}`}
      >
        <DockActionsProvider value={dockActions}>
          <DockviewReact
            theme={isDarkMode ? themeDracula : themeLight}
            components={DOCK_COMPONENTS}
            tabComponents={DOCK_TAB_COMPONENTS}
            defaultTabComponent={WorkspaceDefaultDockTab}
            rightHeaderActionsComponent={DockHeaderActions}
            watermarkComponent={DockWatermark}
            onReady={handleDockReady}
          />
        </DockActionsProvider>
        <AppContextMenu
          anchor={tabContextMenu.state?.anchor ?? null}
          items={tabContextMenuItems}
          onClose={tabContextMenu.close}
          ariaLabel="工作区标签菜单"
          testId="workspace-tab-context-menu"
        />
      </div>
    </div>
  );
}

export default React.memo(WorkspaceMain);

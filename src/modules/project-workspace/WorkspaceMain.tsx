import React, { useMemo } from 'react';
import {
  DockviewReact,
  themeDracula,
  themeLight,
} from 'dockview-react';

import { GroupChatToggleButton } from '@/modules/group-chat';
import { useDockviewPanelManager } from '@/modules/project-workspace/hooks/useDockviewPanelManager';
import { useWorkspaceTerminalLaunch } from '@/modules/project-workspace/hooks/useWorkspaceTerminalLaunch';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import WorkspaceStateView from '@/modules/project-workspace/WorkspaceStateView';
import {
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
  TeamBoardDockPanel,
  TeamBoardDockTab,
  TerminalDockPanel,
} from '@/modules/project-workspace/WorkspaceDockPanels';
import '@/modules/project-workspace/workspaceDock.css';
import { useTheme } from '@/shared/context/ThemeContext';
import type {
  Project,
  ProjectSession,
  SettingsMainTab,
} from '@/shared/types';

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
  'team-board': TeamBoardDockPanel,
  'quota-board': QuotaBoardDockPanel,
  'pokedex-board': PokedexBoardDockPanel,
  groupChat: GroupChatDockPanel,
  terminal: TerminalDockPanel,
  file: FileDockPanel,
};

const DOCK_TAB_COMPONENTS = {
  'team-board': TeamBoardDockTab,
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
  isLoading,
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
    workbenchProjectId,
    openKanban,
    openTeamBoard,
    openQuotaBoard,
    openPokedexBoard,
    openGroupChat,
  } = manager;

  const dockActions = useMemo(
    () => ({ isMobile, openKanban, openTeamBoard, openQuotaBoard, openPokedexBoard, openGroupChat, openNewTerminal }),
    [isMobile, openGroupChat, openKanban, openNewTerminal, openPokedexBoard, openQuotaBoard, openTeamBoard],
  );

  if (isLoading) {
    return <WorkspaceStateView mode="loading" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  if (!selectedProject && !workbenchProjectId) {
    return <WorkspaceStateView mode="empty" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-background">
      {isMobile && (
        <div className="flex h-10 shrink-0 items-center justify-between border-b border-border bg-card px-2">
          <MobileMenuButton onMenuClick={onMenuClick} />
          <span className="truncate px-2 text-xs font-medium text-foreground">
            {selectedProject?.displayName ?? '任务工作台'}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="rounded border border-border px-2 py-1 text-xs text-foreground"
              onClick={openKanban}
            >
              看板
            </button>
            <button
              type="button"
              className="rounded border border-border px-2 py-1 text-xs text-foreground"
              onClick={() => openNewTerminal({ direction: 'within', isPlainShell: true })}
            >
              + 终端
            </button>
            <GroupChatToggleButton compact onOpen={openGroupChat} />
          </div>
        </div>
      )}

      <div className="workspace-dockview min-h-0 flex-1 overflow-hidden">
        <DockActionsProvider value={dockActions}>
          <DockviewReact
            theme={isDarkMode ? themeDracula : themeLight}
            components={DOCK_COMPONENTS}
            tabComponents={DOCK_TAB_COMPONENTS}
            rightHeaderActionsComponent={DockHeaderActions}
            watermarkComponent={DockWatermark}
            onReady={handleDockReady}
          />
        </DockActionsProvider>
      </div>
    </div>
  );
}

export default React.memo(WorkspaceMain);

import { createContext, useContext, useMemo } from 'react';
import type { ReactNode } from 'react';
import type { NavigateFunction } from 'react-router-dom';

import { useProjectsState } from '@/modules/project-workspace/hooks/useProjectsState';
import type { IsSessionProcessing,ServerEvent } from '@/shared/types';

type ProjectsState = ReturnType<typeof useProjectsState>;

type ProjectSidebarState = Pick<
  ProjectsState,
  'sidebarOpen' | 'setSidebarOpen' | 'sidebarSharedProps' | 'openSettings'
>;

type ProjectMainState = Pick<
  ProjectsState,
  | 'projects'
  | 'selectedProject'
  | 'selectedSession'
  | 'setSidebarOpen'
  | 'isLoadingProjects'
  | 'openSettings'
  | 'newSessionTrigger'
  | 'sessionSelectTrigger'
  | 'registerOptimisticSession'
  | 'handleProjectSelect'
  | 'handleDockSessionFocus'
  | 'refreshProjectsSilently'
  | 'renameSession'
>;

type ProjectCommandState = Pick<
  ProjectsState,
  'selectedProject' | 'handleNewSession' | 'openSettings'
>;

type ProjectEffectsState = Pick<
  ProjectsState,
  'openSettings' | 'refreshProjectsSilently' | 'setSidebarOpen'
>;

type ProjectsStateProviderProps = {
  children: ReactNode;
  sessionId?: string;
  navigate: NavigateFunction;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  isMobile: boolean;
  isSessionProcessing: IsSessionProcessing;
};

const ProjectSidebarContext = createContext<ProjectSidebarState | null>(null);
const ProjectMainContext = createContext<ProjectMainState | null>(null);
const ProjectCommandContext = createContext<ProjectCommandState | null>(null);
const ProjectEffectsContext = createContext<ProjectEffectsState | null>(null);

/** Rendered by ProjectWorkspaceRoute to own the workspace's project and session state and expose it through this module's context hooks. */
export function ProjectsStateProvider({
  children,
  sessionId,
  navigate,
  subscribe,
  isMobile,
  isSessionProcessing,
}: ProjectsStateProviderProps) {
  const state = useProjectsState({
    sessionId,
    navigate,
    subscribe,
    isMobile,
    isSessionProcessing,
  });

  const sidebarState = useMemo<ProjectSidebarState>(
    () => ({
      sidebarOpen: state.sidebarOpen,
      setSidebarOpen: state.setSidebarOpen,
      sidebarSharedProps: state.sidebarSharedProps,
      openSettings: state.openSettings,
    }),
    [state.openSettings, state.setSidebarOpen, state.sidebarOpen, state.sidebarSharedProps],
  );

  const mainState = useMemo<ProjectMainState>(
    () => ({
      projects: state.projects,
      selectedProject: state.selectedProject,
      selectedSession: state.selectedSession,
      setSidebarOpen: state.setSidebarOpen,
      isLoadingProjects: state.isLoadingProjects,
      openSettings: state.openSettings,
      newSessionTrigger: state.newSessionTrigger,
      sessionSelectTrigger: state.sessionSelectTrigger,
      registerOptimisticSession: state.registerOptimisticSession,
      handleProjectSelect: state.handleProjectSelect,
      handleDockSessionFocus: state.handleDockSessionFocus,
      refreshProjectsSilently: state.refreshProjectsSilently,
      renameSession: state.renameSession,
    }),
    [
      state.handleDockSessionFocus,
      state.handleProjectSelect,
      state.isLoadingProjects,
      state.newSessionTrigger,
      state.openSettings,
      state.projects,
      state.refreshProjectsSilently,
      state.registerOptimisticSession,
      state.renameSession,
      state.selectedProject,
      state.selectedSession,
      state.sessionSelectTrigger,
      state.setSidebarOpen,
    ],
  );

  const commandState = useMemo<ProjectCommandState>(
    () => ({
      selectedProject: state.selectedProject,
      handleNewSession: state.handleNewSession,
      openSettings: state.openSettings,
    }),
    [state.handleNewSession, state.openSettings, state.selectedProject],
  );

  const effectsState = useMemo<ProjectEffectsState>(
    () => ({
      openSettings: state.openSettings,
      refreshProjectsSilently: state.refreshProjectsSilently,
      setSidebarOpen: state.setSidebarOpen,
    }),
    [
      state.openSettings,
      state.refreshProjectsSilently,
      state.setSidebarOpen,
    ],
  );

  return (
    <ProjectEffectsContext.Provider value={effectsState}>
      <ProjectCommandContext.Provider value={commandState}>
        <ProjectMainContext.Provider value={mainState}>
          <ProjectSidebarContext.Provider value={sidebarState}>
            {children}
          </ProjectSidebarContext.Provider>
        </ProjectMainContext.Provider>
      </ProjectCommandContext.Provider>
    </ProjectEffectsContext.Provider>
  );
}

function useRequiredProjectContext<T>(value: T | null, hookName: string): T {
  if (!value) {
    throw new Error(`${hookName} must be used within ProjectsStateProvider`);
  }
  return value;
}

export function useProjectSidebarState(): ProjectSidebarState {
  return useRequiredProjectContext(useContext(ProjectSidebarContext), 'useProjectSidebarState');
}

export function useProjectMainState(): ProjectMainState {
  return useRequiredProjectContext(useContext(ProjectMainContext), 'useProjectMainState');
}

export function useProjectCommandState(): ProjectCommandState {
  return useRequiredProjectContext(useContext(ProjectCommandContext), 'useProjectCommandState');
}

export function useProjectEffectsState(): ProjectEffectsState {
  return useRequiredProjectContext(useContext(ProjectEffectsContext), 'useProjectEffectsState');
}

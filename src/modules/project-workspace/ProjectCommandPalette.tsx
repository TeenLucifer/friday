import { memo, useCallback } from 'react';

import { useProjectCommandState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { FRIDAY_RETURN_HOME_EVENT } from '@/modules/project-workspace/home';
import { CommandPalette } from '@/modules/command-palette';

/** Rendered by ProjectWorkspaceShell to bind this module's project state to the command-palette module. */
function ProjectCommandPalette() {
  const {
    selectedProject,
    handleNewSession,
    openSettings,
  } = useProjectCommandState();

  const handleReturnHome = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(FRIDAY_RETURN_HOME_EVENT));
    }
  }, []);

  return (
    <CommandPalette
      selectedProject={selectedProject}
      onStartNewChat={handleNewSession}
      onOpenSettings={openSettings}
      onReturnHome={handleReturnHome}
    />
  );
}

export default memo(ProjectCommandPalette);

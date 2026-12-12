import { memo } from 'react';

import { GlobalAutoEvolutionWatcher } from '@/modules/agents';
import { PaletteOpsProvider } from '@/modules/command-palette';
import { GroupChatToastContainer } from '@/modules/group-chat';
import { ImBridgeProvider } from '@/modules/im-bridge';
import ProjectCommandPalette from '@/modules/project-workspace/ProjectCommandPalette';
import ProjectEffects from '@/modules/project-workspace/controllers/ProjectEffects';
import ProjectMainRegion from '@/modules/project-workspace/ProjectMainRegion';
import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';
import { TasksProvider } from '@/modules/tasks';
import type { ProjectWorkspaceShellProps } from '@/shared/types';

/** Rendered by ProjectWorkspaceRoute to lay out the workspace sidebar, main region and global overlays. */
function ProjectWorkspaceShell({
  isMobile,
  navigate,
}: ProjectWorkspaceShellProps) {
  return (
    <PaletteOpsProvider>
      <GlobalAutoEvolutionWatcher />
      <TasksProvider>
        <ImBridgeProvider>
          <div
            className="fixed inset-0 flex bg-[var(--surface-chat)]"
            style={{ bottom: 'var(--keyboard-height, 0px)' }}
          >
            <ProjectEffects navigate={navigate} />
            <ProjectSidebarRegion isMobile={isMobile} />

            <div className="flex min-w-0 flex-1 flex-col">
              <ProjectMainRegion
                isMobile={isMobile}
              />
            </div>

            <GroupChatToastContainer />
            <ProjectCommandPalette />
          </div>
        </ImBridgeProvider>
      </TasksProvider>
    </PaletteOpsProvider>
  );
}

export default memo(ProjectWorkspaceShell);

import { memo } from 'react';

import type { FileGitDecoration, Project } from '@/shared/types';

type SidebarProjectItemProps = {
  project: Project;
  onToggleDirectory: () => void;
  gitDecoration?: FileGitDecoration;
};

/** Renders a repository root row inside SidebarRepoFilesPanel's virtual directory tree. */
function SidebarProjectItem({ project, onToggleDirectory, gitDecoration }: SidebarProjectItemProps) {
  return (
    <div className="flex h-full min-w-0 items-center gap-1 pr-1 text-[13px]">
      <button
        type="button"
        title={project.fullPath}
        onClick={onToggleDirectory}
        className="h-full min-w-0 flex-1 truncate text-left"
      >
        {project.displayName}
      </button>
      {gitDecoration && <span title={gitDecoration.status} className="shrink-0 text-[10px]">●</span>}
    </div>
  );
}

export default memo(SidebarProjectItem);

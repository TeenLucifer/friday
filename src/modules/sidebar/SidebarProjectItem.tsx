import { memo } from 'react';

import type { FileGitDecoration, Project, SidebarProjectListProps } from '@/shared/types';

type SidebarProjectItemProps = Pick<SidebarProjectListProps,
  'onRenameDraftChange' | 'onStartEditingProject' | 'onCancelEditingProject'
  | 'onSaveProjectName' | 't'
> & {
  project: Project;
  onToggleDirectory: () => void;
  directoryExpanded: boolean;
  isEditing: boolean;
  renameDraft: string;
  gitDecoration?: FileGitDecoration;
};

/** Used by SidebarProjectList inside VS Code's virtual rows; project actions live in its context menu. */
function SidebarProjectItem({ project, onToggleDirectory, isEditing, renameDraft, gitDecoration,
  onRenameDraftChange, onStartEditingProject, onCancelEditingProject,
  onSaveProjectName, t }: SidebarProjectItemProps) {
  return <>
    <div className="flex h-full min-w-0 items-center gap-1 pr-1 text-[13px]"
      onKeyDown={(event) => {
        if (!isEditing && event.key === 'F2') { event.preventDefault(); event.stopPropagation(); onStartEditingProject(project); }
      }}>
      {isEditing ? <input autoFocus aria-label={t('projects.projectNamePlaceholder')}
        className="h-5 min-w-0 flex-1 border border-primary bg-background px-1 text-[13px] outline-none"
        value={renameDraft} onChange={(event) => onRenameDraftChange(event.target.value)}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter') onSaveProjectName(project.projectId, renameDraft);
          if (event.key === 'Escape') onCancelEditingProject();
        }} /> : <button type="button" title={project.fullPath} onClick={onToggleDirectory} className="h-full min-w-0 flex-1 truncate text-left">{project.displayName}</button>}
      {gitDecoration && <span title={gitDecoration.status} className="shrink-0 text-[10px]">●</span>}
    </div>
  </>;
}

export default memo(SidebarProjectItem);

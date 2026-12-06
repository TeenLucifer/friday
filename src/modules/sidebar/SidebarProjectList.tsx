import { useEffect, useState } from 'react';

import type { SidebarProjectListProps } from '@/shared/types';
import { getPageTitle } from '@/shared/utils';
import SidebarProjectItem from '@/modules/sidebar/SidebarProjectItem';
import SidebarProjectsState from '@/modules/sidebar/SidebarProjectsState';
import SidebarProjectTree from '@/modules/sidebar/SidebarProjectTree';
import { usePaletteOps } from '@/modules/command-palette';
import { sortProjects } from '@/modules/sidebar/utils/sidebarProjectFormatting';


/** Rendered by SidebarContent to show the VS Code file tree and route file opens to the existing editor. */
export default function SidebarProjectList(actions: SidebarProjectListProps) {
  const { projects, filteredProjects, projectSortOrder = 'name', directoryRefreshVersion, selectedProject, selectedSession,
    isLoading, loadingProgress, activeRename,
    onProjectSelect, onOpenSessions, onDirectorySelect, onStartEditingProject, onCancelEditingProject,
    onSaveProjectName, onDeleteProject, onRenameDraftChange, t } = actions;
  const palette = usePaletteOps();
  // Freeze date ranks, not project objects: titles and running state stay live
  // while transcript updates cannot move a folder out from under the pointer.
  const [directoryOrder, setDirectoryOrder] = useState(() => ({
    sortOrder: projectSortOrder, refreshVersion: directoryRefreshVersion,
    ids: sortProjects(projects, projectSortOrder).map((project) => project.projectId),
  }));
  const currentIds = new Set(projects.map((project) => project.projectId));
  const rankedIds = new Set(directoryOrder.ids);
  let effectiveOrder = directoryOrder;
  if (directoryOrder.sortOrder !== projectSortOrder
    || directoryOrder.refreshVersion !== directoryRefreshVersion
    || projects.some((project) => !rankedIds.has(project.projectId))) {
    effectiveOrder = {
      sortOrder: projectSortOrder,
      refreshVersion: directoryRefreshVersion,
      ids: sortProjects(projects, projectSortOrder).map((project) => project.projectId),
    };
    setDirectoryOrder(effectiveOrder);
  } else if (directoryOrder.ids.some((id) => !currentIds.has(id))) {
    effectiveOrder = { ...directoryOrder, ids: directoryOrder.ids.filter((id) => currentIds.has(id)) };
    setDirectoryOrder(effectiveOrder);
  }
  const visibleProjects = new Map(filteredProjects.map((project) => [project.projectId, project]));
  const directoryProjects = projectSortOrder === 'date'
    ? effectiveOrder.ids.flatMap((id) => visibleProjects.get(id) ? [visibleProjects.get(id)!] : [])
    : filteredProjects;
  // Only the initial file open needs a project to mount the otherwise empty workspace.
  const [pendingFile, setPendingFile] = useState<{ path: string; projectId: string } | null>(null);
  useEffect(() => {
    if (!pendingFile || selectedProject?.projectId !== pendingFile.projectId) return;
    const frame = requestAnimationFrame(() => {
      palette.openFileInEditor(pendingFile.path);
      setPendingFile(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [pendingFile, selectedProject?.projectId, palette]);
  const openFile = (path: string) => {
    const key = path.replace(/\\/g, '/').toLowerCase();
    const owner = projects.filter((project) => key.startsWith(`${(project.fullPath || project.path || '').replace(/\\/g, '/').toLowerCase()}/`))
      .sort((a, b) => (b.fullPath || b.path || '').length - (a.fullPath || a.path || '').length)[0] || selectedProject || projects[0];
    if (!owner) return;
    if (selectedProject) {
      palette.openFileInEditor(path, undefined, owner);
      return;
    }
    onProjectSelect(owner);
    setPendingFile({ path, projectId: owner.projectId });
  };
  const pageTitle = getPageTitle(selectedProject, selectedSession);
  const state = (
    <SidebarProjectsState
      isLoading={isLoading}
      loadingProgress={loadingProgress}
      projectsCount={projects.length}
      filteredProjectsCount={filteredProjects.length}
      t={t}
    />
  );

  useEffect(() => {
    document.title = pageTitle;
  }, [pageTitle]);

  const showProjects = !isLoading && projects.length > 0 && filteredProjects.length > 0;

  return (
    <div className="h-full min-h-0">
      {!showProjects ? state : <SidebarProjectTree
        projects={directoryProjects}
        sortOrder={projectSortOrder}
        directoryRefreshVersion={directoryRefreshVersion}
        selectedProject={selectedProject}
        revealMatches={filteredProjects.length < projects.length}
        t={t}
        onOpenFile={openFile}
        onDirectorySelect={onDirectorySelect}
        onOpenSessions={onOpenSessions}
        onRenameProject={onStartEditingProject}
        onRemoveProject={onDeleteProject}
        renderProject={(project, toggleDirectory, directoryExpanded, gitDecoration) => {
          const rename = activeRename?.target === 'project' && activeRename.id === project.projectId ? activeRename : null;
          return <SidebarProjectItem
            project={project}
            onToggleDirectory={toggleDirectory}
            directoryExpanded={directoryExpanded}
            gitDecoration={gitDecoration}
            isEditing={rename !== null}
            renameDraft={rename?.draft ?? ''}
            onRenameDraftChange={onRenameDraftChange}
            onStartEditingProject={onStartEditingProject}
            onCancelEditingProject={onCancelEditingProject}
            onSaveProjectName={onSaveProjectName}
            t={t}
          />;
        }} />}
    </div>
  );
}

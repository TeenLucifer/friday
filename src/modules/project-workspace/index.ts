export { default as ProjectWorkspaceRoute } from '@/modules/project-workspace/ProjectWorkspaceRoute';
export {
  FRIDAY_ACTIVE_FILE_CHANGED_EVENT,
  FRIDAY_OPEN_FILES_WORKSPACE_EVENT,
  FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT,
  getActiveWorkspaceFile,
  requestOpenFilesWorkspace,
  requestRevealWorkspaceDirectory,
  type ActiveWorkspaceFileSnapshot,
  type RevealWorkspaceDirectoryRequest,
} from '@/modules/project-workspace/filesWorkspaceNav';
export {
  dispatchWorkbenchDetailReturn,
  FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT,
  FRIDAY_WORKBENCH_DETAIL_RETURN_EVENT,
  peekActiveWorkbenchReturnTo,
  type WorkbenchDetailNavTarget,
  type WorkbenchDetailReturnTarget,
} from '@/modules/project-workspace/workbenchDetailNav';

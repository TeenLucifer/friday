export { TasksProvider, useTasks } from '@/modules/tasks/context/TasksContext';
export type { NodeTaskSnapshot, RepoGitSummary, TaskDirectoryTarget, TaskWorkspaceActions } from '@/modules/tasks/context/TasksContext';
export {
  FRIDAY_OPEN_FOLDER_PICKER_EVENT,
  type MountedFolderSummary,
  type OpenFolderPickerEventDetail,
  type OpenFolderResult,
  type TaskFolderRecord,
  type WorkbenchTaskWithFolders,
  type WorkbenchTasksLayoutPayload,
} from '@/modules/tasks/types';
export { default as KanbanBoard } from '@/modules/tasks/KanbanBoard';
export type { KanbanBoardProps } from '@/modules/tasks/KanbanBoard';
export {
  buildProjectContextMenuItems,
  openProjectGroupChatChannel,
  ProjectActionConfirmModal,
  resolveProjectReadmePath,
} from '@/modules/tasks/projectContextMenu';
export type {
  BuildProjectContextMenuOptions,
  ProjectActionConfirmModalProps,
  ProjectContextTarget,
  ProjectPendingConfirmAction,
} from '@/modules/tasks/projectContextMenu';
export { default as TaskDetailDrawer } from '@/modules/tasks/TaskDetailDrawer';
export { SessionInlineRenameControl } from '@/modules/tasks/TaskContextQuickTools';
export type {
  SessionInlineRenameControlProps,
  TaskContextDirectoryTarget,
} from '@/modules/tasks/TaskContextQuickTools';
export { default as TaskFormModal } from '@/modules/tasks/TaskFormModal';
export {
  getRepoDisplayLabel,
  normalizeBoardTaskStatus,
  resolveRepoPath,
  type BoardTaskStatus,
} from '@/modules/tasks/utils/taskBoardApi';

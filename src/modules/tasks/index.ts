export { TasksProvider, useTasks } from '@/modules/tasks/context/TasksContext';
export type { NodeTaskSnapshot, RepoGitSummary, TaskRepoDrawerTarget, TaskWorkspaceActions } from '@/modules/tasks/context/TasksContext';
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
export {
  SessionInlineRenameControl,
  TaskContextQuickActions,
  useResolvedTaskContext,
} from '@/modules/tasks/TaskContextQuickTools';
export type { TaskContextDirectoryTarget } from '@/modules/tasks/TaskContextQuickTools';
export { default as TaskFormModal } from '@/modules/tasks/TaskFormModal';
export {
  getRepoDisplayLabel,
  normalizeBoardTaskStatus,
  resolveRepoPath,
  type BoardTaskStatus,
} from '@/modules/tasks/utils/taskBoardApi';

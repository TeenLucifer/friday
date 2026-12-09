export { TasksProvider, useTasks } from '@/modules/tasks/context/TasksContext';
export type { NodeTaskSnapshot, RepoGitSummary, TaskRepoDrawerTarget, TaskWorkspaceActions } from '@/modules/tasks/context/TasksContext';
export { default as KanbanBoard } from '@/modules/tasks/KanbanBoard';
export type { KanbanBoardProps } from '@/modules/tasks/KanbanBoard';
export { default as TaskDetailDrawer } from '@/modules/tasks/TaskDetailDrawer';
export {
  SessionInlineRenameControl,
  TaskContextQuickActions,
  useResolvedTaskContext,
} from '@/modules/tasks/TaskContextQuickTools';
export { default as TaskFormModal } from '@/modules/tasks/TaskFormModal';

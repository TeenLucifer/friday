import type { WorkbenchTask, WorkbenchTasksPayload } from '@/shared/types';

/**
 * Folder attached to a workbench project/task (v3.5.21 Contract A).
 * Supports both legacy relative repo names under `workbenchRoot` and arbitrary
 * absolute local directories mounted via `POST /api/tasks/open-folder` or `PATCH /api/tasks/:id`.
 */
export type TaskFolderRecord = {
  /** Canonical local absolute path (or legacy resolved path under workbenchRoot). */
  path: string;
  /** Display basename (e.g. "shop", "friday"). */
  name: string;
  /** Whether the directory currently exists on disk on the owning node. */
  exists: boolean;
  /** Stable file-tree projectId encoding for this folder root. */
  projectId: string;
  /** True when resolved from a legacy relative repo name under workbenchRoot. */
  isLegacyRepo: boolean;
};

/**
 * Aggregated mounted folder root returned at the top level of `GET /api/tasks`
 * so the left Files tree can display every active project's mounted folders.
 */
export type MountedFolderSummary = {
  path: string;
  name: string;
  exists: boolean;
  projectId: string;
  taskId: string;
  taskTitle: string;
};

/** Extended `WorkbenchTask` including optional v3.5.21 resolved `folders` metadata. */
export type WorkbenchTaskWithFolders = WorkbenchTask & {
  folders?: TaskFolderRecord[];
};

/** Extended `GET /api/tasks` payload carrying v3.5.21 layout flags and mounted folder roots. */
export type WorkbenchTasksLayoutPayload = WorkbenchTasksPayload & {
  isLegacyWorkbench?: boolean;
  agentsRoot?: string;
  mountedFolders?: MountedFolderSummary[];
  tasks: WorkbenchTaskWithFolders[];
};

/** Response payload returned by `POST /api/tasks/open-folder`. */
export type OpenFolderResult = {
  ok: boolean;
  created: boolean;
  task: WorkbenchTaskWithFolders;
};

/** Custom window event to open the shared FolderPickerModal from Files empty states. */
export const FRIDAY_OPEN_FOLDER_PICKER_EVENT = 'friday:open-folder-picker';

export type OpenFolderPickerEventDetail = {
  nodeId?: string;
  initialPath?: string;
};

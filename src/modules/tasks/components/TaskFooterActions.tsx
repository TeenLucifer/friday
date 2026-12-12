import { Archive, ArchiveRestore, Trash2 } from 'lucide-react';

import type { BoardTaskStatus, TaskCloseMode } from '@/modules/tasks/utils/taskBoardApi';
import { PixelBusyMatrix } from '@/shared/ui';

export type TaskFooterActionsProps = {
  taskId: string;
  taskTitle: string;
  isTopLevelProject: boolean;
  safeStatus: BoardTaskStatus;
  deleteConfirmOpen: boolean;
  deletingTask: boolean;
  closePanelOpen: boolean;
  closingMode: TaskCloseMode | null;
  readOnly?: boolean;
  onOpenDeleteConfirm: () => void;
  onCancelDeleteConfirm: () => void;
  onConfirmDelete: () => void;
  onOpenClosePanel: () => void;
  onCancelClosePanel: () => void;
  onCloseProject: (mode: TaskCloseMode) => void;
  onRestoreArchived: (taskId: string) => void;
};

/** Bottom lifecycle footer inside TaskDetailDrawer: 2-step delete confirmation, close/archive choices, and restore action. */
export function TaskFooterActions({
  taskId,
  taskTitle,
  isTopLevelProject,
  safeStatus,
  deleteConfirmOpen,
  deletingTask,
  closePanelOpen,
  closingMode,
  readOnly = false,
  onOpenDeleteConfirm,
  onCancelDeleteConfirm,
  onConfirmDelete,
  onOpenClosePanel,
  onCancelClosePanel,
  onCloseProject,
  onRestoreArchived,
}: TaskFooterActionsProps) {
  return (
    <div className="shrink-0 space-y-2 border-t border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-5 py-3.5">
      {deleteConfirmOpen ? (
        <div
          data-testid="drawer-delete-confirm"
          className="space-y-2.5 rounded-xl bg-destructive/10 p-3"
        >
          <p className="text-[11px] leading-relaxed text-destructive">
            {isTopLevelProject
              ? `确认删除项目「${taskTitle}」？将同时移除项目目录与关联记录，此操作不可撤销。`
              : `确认删除子任务「${taskTitle}」？此操作不可撤销。`}
          </p>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              data-testid="drawer-delete-cancel"
              disabled={deletingTask}
              onClick={onCancelDeleteConfirm}
              className="rounded-lg bg-[var(--surface-bubble)] px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="drawer-delete-confirm-btn"
              disabled={deletingTask}
              onClick={onConfirmDelete}
              className="inline-flex items-center gap-1 rounded-lg bg-destructive px-2.5 py-1 text-[11px] font-medium text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {deletingTask ? (
                <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
              ) : (
                <Trash2 className="h-3 w-3" />
              )}
              <span>{deletingTask ? '删除中…' : '确认删除'}</span>
            </button>
          </div>
        </div>
      ) : isTopLevelProject && closePanelOpen ? (
        <div data-testid="drawer-close-confirm" className="space-y-2 rounded-xl bg-[var(--surface-bubble)] p-3">
          <div className="flex items-center justify-between text-[11px] font-medium text-foreground">
            <span>选择结项归档方式</span>
            <button
              type="button"
              onClick={onCancelClosePanel}
              className="text-muted-foreground hover:text-foreground"
            >
              取消
            </button>
          </div>
          <div className="flex flex-col gap-1.5">
            <button
              type="button"
              disabled={closingMode !== null}
              data-testid="drawer-close-summarize"
              onClick={() => onCloseProject('summarize_and_archive')}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {closingMode === 'summarize_and_archive' && (
                <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
              )}
              通知成员沉淀总结并归档
            </button>
            <button
              type="button"
              disabled={closingMode !== null}
              data-testid="drawer-close-archive-only"
              onClick={() => onCloseProject('archive_only')}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--surface-sidebar)] px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-50"
            >
              {closingMode === 'archive_only' ? (
                <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
              ) : (
                <Archive className="h-3.5 w-3.5" />
              )}
              直接解绑归档
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          {isTopLevelProject && (
            safeStatus === 'archived' || safeStatus === 'done' ? (
              <button
                type="button"
                data-testid="drawer-restore-project-btn"
                disabled={readOnly}
                title={readOnly ? '离线只读' : undefined}
                onClick={() => onRestoreArchived(taskId)}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--surface-bubble)] px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-primary disabled:cursor-not-allowed disabled:opacity-45"
              >
                <ArchiveRestore className="h-3.5 w-3.5" />
                恢复到进行中
              </button>
            ) : (
              <button
                type="button"
                data-testid="drawer-close-project-btn"
                disabled={readOnly}
                title={readOnly ? '离线只读' : undefined}
                onClick={onOpenClosePanel}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--surface-bubble)] px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Archive className="h-3.5 w-3.5" />
                结项归档
              </button>
            )
          )}

          <button
            type="button"
            data-testid="drawer-delete-task-btn"
            disabled={readOnly}
            title={readOnly ? '离线只读' : undefined}
            onClick={onOpenDeleteConfirm}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--surface-bubble)] px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-45 ${
              isTopLevelProject ? 'shrink-0' : 'w-full'
            }`}
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{isTopLevelProject ? '删除项目' : '删除子任务'}</span>
          </button>
        </div>
      )}
    </div>
  );
}

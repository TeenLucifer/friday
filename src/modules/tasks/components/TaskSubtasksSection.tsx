import { useState, type FormEvent } from 'react';

import type { TaskWorkspaceActions } from '@/modules/tasks/context/TasksContext';
import {
  decodeAssigneeCompositeValue,
  normalizeBoardTaskStatus,
  resolveAssigneeCompositeValue,
  type BoardTaskStatus,
  type ExtendedWorkbenchTask,
  type TaskAgentRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import type { LLMProvider } from '@/shared/types';
import {
  FridaySelect,
  PixelPlusIcon,
  PixelTerminalIcon,
  type FridaySelectOption,
} from '@/shared/ui';

export type TaskSubtasksSectionProps = {
  parentRepos: readonly string[];
  subtasks: readonly ExtendedWorkbenchTask[];
  doneSubtasks: number;
  activeNodeId: string;
  agentByCompositeKey: ReadonlyMap<string, TaskAgentRecord>;
  agentById: ReadonlyMap<string, TaskAgentRecord>;
  subtaskStatusOptions: FridaySelectOption[];
  subtaskAssigneeSelectOptions: FridaySelectOption[];
  newSubtaskAssigneeOptions: FridaySelectOption[];
  newSubtaskTitle: string;
  newSubtaskAssignee: string;
  addingSubtask: boolean;
  readOnly?: boolean;
  workspaceActions: TaskWorkspaceActions;
  onSelectTask: (taskId: string) => void;
  onUpdateTaskStatus: (taskId: string, status: BoardTaskStatus) => Promise<unknown>;
  onUpdateSubtaskAssignee: (
    taskId: string,
    assignee: { assigneeAgentId: string | null; assigneeNodeId: string | null },
  ) => Promise<unknown>;
  onNewSubtaskTitleChange: (value: string) => void;
  onNewSubtaskAssigneeChange: (value: string) => void;
  onCreateSubtask: (event: FormEvent) => void;
};

/** Subtasks list and inline creation form rendered for top-level projects inside TaskDetailDrawer. */
export function TaskSubtasksSection({
  parentRepos,
  subtasks,
  doneSubtasks,
  activeNodeId,
  agentByCompositeKey,
  agentById,
  subtaskStatusOptions,
  subtaskAssigneeSelectOptions,
  newSubtaskAssigneeOptions,
  newSubtaskTitle,
  newSubtaskAssignee,
  addingSubtask,
  readOnly = false,
  workspaceActions,
  onSelectTask,
  onUpdateTaskStatus,
  onUpdateSubtaskAssignee,
  onNewSubtaskTitleChange,
  onNewSubtaskAssigneeChange,
  onCreateSubtask,
}: TaskSubtasksSectionProps) {
  const [onlyIncomplete, setOnlyIncomplete] = useState(false);
  const incompleteCount = Math.max(0, subtasks.length - doneSubtasks);
  const visibleSubtasks = onlyIncomplete
    ? subtasks.filter((child) => normalizeBoardTaskStatus(child.status) !== 'done')
    : subtasks;

  return (
    <section data-testid="drawer-subtasks-section" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            子任务
          </h4>
          <span className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
            {doneSubtasks}/{subtasks.length}
          </span>
        </div>
        {subtasks.length > 0 && (
          <button
            type="button"
            data-testid="subtasks-filter-incomplete"
            aria-pressed={onlyIncomplete}
            onClick={() => setOnlyIncomplete((prev) => !prev)}
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors ${
              onlyIncomplete
                ? 'border-primary/50 bg-primary/15 text-primary'
                : 'border-border/75 bg-background/70 text-muted-foreground hover:border-primary/40 hover:text-foreground'
            }`}
          >
            <span>仅看未完成</span>
            <span className="font-pixel text-[8px] tabular-nums opacity-80">{incompleteCount}</span>
          </button>
        )}
      </div>

      {subtasks.length > 0 && (
        visibleSubtasks.length === 0 ? (
          <p
            data-testid="subtasks-all-done-hint"
            className="rounded border border-dashed border-border/70 px-2.5 py-2 text-center text-[11px] text-muted-foreground"
          >
            全部 {subtasks.length} 项子任务已完成
          </p>
        ) : (
        <div className="space-y-1.5">
          {visibleSubtasks.map((child) => {
            const childStatus = normalizeBoardTaskStatus(child.status);
            const childAssigneeKey = resolveAssigneeCompositeValue(
              child.assigneeAgentId,
              child.assigneeNodeId,
              activeNodeId,
            );
            const childAssignee = childAssigneeKey
              ? (agentByCompositeKey.get(childAssigneeKey)
                ?? (child.assigneeAgentId ? agentById.get(child.assigneeAgentId) : undefined))
              : undefined;
            const childTerminalTarget = childAssignee?.sessionId
              ? {
                  session: {
                    provider: (childAssignee.provider || 'agy') as LLMProvider,
                    id: childAssignee.sessionId,
                    label: childAssignee.name,
                  },
                  nodeId: childAssignee.nodeId || activeNodeId,
                }
              : child.sessions[0]
                ? {
                    session: child.sessions[0],
                    nodeId: activeNodeId,
                  }
                : null;
            return (
              <div
                key={child.id}
                data-testid={`drawer-subtask-row-${child.id}`}
                className="flex flex-col gap-1.5 rounded border border-border/70 bg-background/60 p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectTask(child.id)}
                    className={`min-w-0 flex-1 truncate text-left text-xs font-medium hover:text-primary ${
                      childStatus === 'done' ? 'text-muted-foreground line-through' : 'text-foreground'
                    }`}
                  >
                    {child.title}
                  </button>
                  {childTerminalTarget && (
                    <button
                      type="button"
                      aria-label={`打开子任务「${child.title}」终端`}
                      title="打开终端"
                      onClick={() => {
                        workspaceActions.openTaskSession(
                          childTerminalTarget.session,
                          child.repos[0] ?? parentRepos[0],
                          child.id,
                          childTerminalTarget.nodeId,
                        );
                      }}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <PixelTerminalIcon className="h-3 w-3" />
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <FridaySelect
                    ariaLabel={`子任务「${child.title}」状态`}
                    data-testid={`drawer-subtask-status-${child.id}`}
                    size="xs"
                    value={childStatus}
                    disabled={readOnly}
                    options={subtaskStatusOptions}
                    onChange={(nextValue) =>
                      void onUpdateTaskStatus(child.id, nextValue as BoardTaskStatus)
                    }
                    className="bg-card"
                  />

                  <FridaySelect
                    ariaLabel={`指派「${child.title}」负责人`}
                    data-testid={`drawer-subtask-assignee-${child.id}`}
                    size="xs"
                    value={childAssigneeKey}
                    disabled={readOnly}
                    options={subtaskAssigneeSelectOptions}
                    onChange={(nextValue) =>
                      void onUpdateSubtaskAssignee(child.id, decodeAssigneeCompositeValue(nextValue))
                    }
                    className="min-w-0 flex-1 bg-card"
                  />
                </div>
              </div>
            );
          })}
        </div>
        )
      )}

      {/* Inline + 添加子任务 */}
      {!readOnly && (
        <form
          data-testid="drawer-add-subtask-form"
          onSubmit={onCreateSubtask}
          className="flex flex-wrap items-center gap-1.5 rounded border border-dashed border-border bg-background/40 p-2"
        >
          <input
            type="text"
            aria-label="新子任务标题"
            value={newSubtaskTitle}
            onChange={(event) => onNewSubtaskTitleChange(event.target.value)}
            placeholder="+ 添加子任务…"
            className="h-7 min-w-0 flex-1 rounded border border-input bg-card px-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
          />
          <FridaySelect
            ariaLabel="新子任务负责人"
            data-testid="drawer-new-subtask-assignee-select"
            size="sm"
            value={newSubtaskAssignee}
            options={newSubtaskAssigneeOptions}
            onChange={onNewSubtaskAssigneeChange}
            className="max-w-[130px] bg-card"
          />
          <button
            type="submit"
            disabled={addingSubtask || !newSubtaskTitle.trim()}
            className="inline-flex h-7 items-center gap-1 rounded border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:border-primary/60 hover:text-primary disabled:opacity-50"
          >
            <PixelPlusIcon className="h-3 w-3" />
            添加
          </button>
        </form>
      )}
    </section>
  );
}

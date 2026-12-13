import { useState, type FormEvent } from 'react';
import { ChevronRight } from 'lucide-react';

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
  selfPeerId?: string | null;
  agentByCompositeKey: ReadonlyMap<string, TaskAgentRecord>;
  agentById?: ReadonlyMap<string, TaskAgentRecord>;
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

/** Compact single-row (~49px) subtasks list and inline creation form inside TaskDetailDrawer (`034`). */
export function TaskSubtasksSection({
  parentRepos,
  subtasks,
  doneSubtasks,
  activeNodeId,
  selfPeerId,
  agentByCompositeKey,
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

  const memberOptionCount = subtaskAssigneeSelectOptions.filter((opt) => opt.value !== '').length;
  const assigneeMenuClass =
    'p-3.5 [&_[role=option]]:min-h-[42px] [&_[role=option]]:text-[14px] [&_[role=option]]:pl-7';
  const assigneeMenuMaxHeight = memberOptionCount <= 6 ? 420 : 360;

  return (
    <section data-testid="drawer-subtasks-section" className="space-y-3">
      <div className="flex min-h-[36px] flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <h4 className="text-[18px] font-semibold text-foreground">
            子任务
          </h4>
          <span className="font-pixel text-[13px] tabular-nums text-[#905800] dark:text-[#FFD16A]">
            {doneSubtasks}/{subtasks.length}
          </span>
          {doneSubtasks > 0 && incompleteCount > 0 && (
            <button
              type="button"
              data-testid="subtasks-filter-incomplete"
              aria-pressed={onlyIncomplete}
              onClick={() => setOnlyIncomplete((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 rounded-sm px-2.5 py-1 text-[12px] font-medium transition-colors ${
                onlyIncomplete
                  ? 'bg-primary/15 text-primary'
                  : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
            >
              <span>隐藏已完成</span>
              <span className="tabular-nums opacity-80">{incompleteCount}</span>
            </button>
          )}
        </div>
      </div>

      {subtasks.length > 0 && (
        visibleSubtasks.length === 0 ? (
          <p
            data-testid="subtasks-all-done-hint"
            className="py-4 text-center text-[13px] text-muted-foreground/75"
          >
            全部 {subtasks.length} 项子任务已完成
          </p>
        ) : (
          <div className="divide-y divide-[var(--surface-hairline)]">
            {visibleSubtasks.map((child) => {
              const childStatus = normalizeBoardTaskStatus(child.status);
              const childAssigneeKey = resolveAssigneeCompositeValue(
                child.assigneeAgentId,
                child.assigneeNodeId,
                activeNodeId,
                selfPeerId,
              );
              const childAssignee = childAssigneeKey
                ? agentByCompositeKey.get(childAssigneeKey)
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
                  className="flex min-h-[49px] items-center gap-3 px-1.5 py-2 transition-colors hover:bg-[var(--surface-hover)]"
                >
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
                    className="shrink-0"
                  />

                  <button
                    type="button"
                    onClick={() => onSelectTask(child.id)}
                    className={`min-w-0 flex-1 truncate text-left text-[14.5px] font-medium hover:text-primary ${
                      childStatus === 'done' ? 'text-muted-foreground line-through' : 'text-foreground'
                    }`}
                  >
                    {child.title}
                  </button>

                  <div className="flex shrink-0 items-center gap-2">
                    <FridaySelect
                      ariaLabel={`指派「${child.title}」负责人`}
                      data-testid={`drawer-subtask-assignee-${child.id}`}
                      size="xs"
                      value={childAssigneeKey}
                      disabled={readOnly}
                      options={subtaskAssigneeSelectOptions}
                      menuMaxHeight={assigneeMenuMaxHeight}
                      menuClassName={assigneeMenuClass}
                      onChange={(nextValue) =>
                        void onUpdateSubtaskAssignee(child.id, decodeAssigneeCompositeValue(nextValue))
                      }
                      className="min-w-[104px] max-w-[160px]"
                    />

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
                        className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <PixelTerminalIcon className="h-3.5 w-3.5" />
                      </button>
                    )}

                    <button
                      type="button"
                      aria-label={`查看子任务「${child.title}」详情`}
                      onClick={() => onSelectTask(child.id)}
                      className="rounded-sm p-1 text-muted-foreground hover:text-foreground"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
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
          className="friday-gba-card flex flex-wrap items-center gap-2 p-2.5"
        >
          <input
            type="text"
            aria-label="新子任务标题"
            value={newSubtaskTitle}
            onChange={(event) => onNewSubtaskTitleChange(event.target.value)}
            placeholder="新子任务…"
            className="friday-gba-input h-9 min-w-0 flex-1 px-3 text-[14px]"
          />
          <FridaySelect
            ariaLabel="新子任务负责人"
            data-testid="drawer-new-subtask-assignee-select"
            size="md"
            value={newSubtaskAssignee}
            options={newSubtaskAssigneeOptions}
            menuMaxHeight={assigneeMenuMaxHeight}
            menuClassName={assigneeMenuClass}
            onChange={onNewSubtaskAssigneeChange}
            className="h-9 max-w-[150px]"
          />
          <button
            type="submit"
            disabled={addingSubtask || !newSubtaskTitle.trim()}
            className="friday-gba-btn-primary inline-flex h-9 items-center gap-1.5 px-3.5 text-[14px] font-medium disabled:opacity-45"
          >
            <PixelPlusIcon className="h-3.5 w-3.5" />
            添加
          </button>
        </form>
      )}
    </section>
  );
}

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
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
  /** Controlled incomplete-only filter (preserved across tab switches and subtask round-trips). */
  onlyIncomplete?: boolean;
  onOnlyIncompleteChange?: (next: boolean) => void;
  /** Subtask ID to scroll into view, focus, and briefly highlight on return / search jump. */
  focusedSubtaskId?: string | null;
  onFocusedSubtaskHandled?: () => void;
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
  onlyIncomplete: controlledOnlyIncomplete,
  onOnlyIncompleteChange,
  focusedSubtaskId = null,
  onFocusedSubtaskHandled,
  workspaceActions,
  onSelectTask,
  onUpdateTaskStatus,
  onUpdateSubtaskAssignee,
  onNewSubtaskTitleChange,
  onNewSubtaskAssigneeChange,
  onCreateSubtask,
}: TaskSubtasksSectionProps) {
  const [uncontrolledOnlyIncomplete, setUncontrolledOnlyIncomplete] = useState(false);
  const onlyIncomplete = controlledOnlyIncomplete ?? uncontrolledOnlyIncomplete;
  const setOnlyIncomplete = useCallback(
    (next: boolean) => {
      if (onOnlyIncompleteChange) {
        onOnlyIncompleteChange(next);
      } else {
        setUncontrolledOnlyIncomplete(next);
      }
    },
    [onOnlyIncompleteChange],
  );

  const incompleteCount = Math.max(0, subtasks.length - doneSubtasks);

  // UX-04: When 「未完成」 filter is active and the last remaining incomplete subtask is completed,
  // automatically switch back to 「全部」 so the list and filter controls never collapse to blank.
  useEffect(() => {
    if (onlyIncomplete && subtasks.length > 0 && incompleteCount === 0) {
      setOnlyIncomplete(false);
    }
  }, [incompleteCount, onlyIncomplete, setOnlyIncomplete, subtasks.length]);

  const visibleSubtasks = onlyIncomplete
    ? subtasks.filter((child) => normalizeBoardTaskStatus(child.status) !== 'done')
    : subtasks;

  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const titleBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const highlightSeqRef = useRef(0);
  const [highlightState, setHighlightState] = useState<{ id: string; seq: number } | null>(null);
  const highlightedSubtaskId = highlightState?.id ?? null;

  // UX-02 / UX-15: Locate, focus, and briefly highlight the target subtask row (or nearest visible sibling if filtered out).
  useEffect(() => {
    if (!focusedSubtaskId || visibleSubtasks.length === 0) return;
    let resolvedId: string | null = null;
    if (visibleSubtasks.some((item) => item.id === focusedSubtaskId)) {
      resolvedId = focusedSubtaskId;
    } else {
      const origIndex = subtasks.findIndex((item) => item.id === focusedSubtaskId);
      if (origIndex >= 0) {
        let bestId = visibleSubtasks[0]!.id;
        let bestDist = Number.POSITIVE_INFINITY;
        for (const candidate of visibleSubtasks) {
          const idx = subtasks.findIndex((item) => item.id === candidate.id);
          const dist = idx >= 0 ? Math.abs(idx - origIndex) : Number.POSITIVE_INFINITY;
          if (dist < bestDist) {
            bestDist = dist;
            bestId = candidate.id;
          }
        }
        resolvedId = bestId;
      } else {
        resolvedId = visibleSubtasks[0]!.id;
      }
    }

    if (resolvedId) {
      const nextSeq = ++highlightSeqRef.current;
      setHighlightState({ id: resolvedId, seq: nextSeq });
      rowRefs.current.get(resolvedId)?.scrollIntoView?.({ block: 'nearest' });
      titleBtnRefs.current.get(resolvedId)?.focus?.({ preventScroll: true });
    }
    onFocusedSubtaskHandled?.();
  }, [focusedSubtaskId, onFocusedSubtaskHandled, subtasks, visibleSubtasks]);

  // Separate effect owns the 1800ms fade-out timer so parent clearing `focusedSubtaskId` never cancels it prematurely.
  useEffect(() => {
    if (!highlightState) return undefined;
    const activeSeq = highlightState.seq;
    const timer = window.setTimeout(() => {
      setHighlightState((prev) => (prev?.seq === activeSeq ? null : prev));
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [highlightState]);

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
          <span className="font-pixel text-[13px] tabular-nums text-[var(--gba-gold-text)]">
            {doneSubtasks}/{subtasks.length}
          </span>
          {subtasks.length > 0 && (
            <div
              role="group"
              aria-label="筛选子任务状态"
              data-testid="subtasks-filter-group"
              className="inline-flex items-center gap-0.5 rounded-sm bg-[var(--surface-bubble)] p-0.5"
            >
              <button
                type="button"
                data-testid="subtasks-filter-all"
                aria-pressed={!onlyIncomplete}
                onClick={() => setOnlyIncomplete(false)}
                className={`inline-flex items-center gap-1 rounded-[2px] px-2.5 py-1 text-[12px] transition-colors ${
                  !onlyIncomplete
                    ? 'bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] font-semibold text-primary dark:text-[var(--gba-blue)]'
                    : 'font-medium text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                }`}
              >
                <span>全部</span>
                <span className="tabular-nums opacity-85">{subtasks.length}</span>
              </button>
              <button
                type="button"
                data-testid="subtasks-filter-incomplete"
                aria-pressed={onlyIncomplete}
                disabled={incompleteCount === 0}
                onClick={() => setOnlyIncomplete(true)}
                className={`inline-flex items-center gap-1 rounded-[2px] px-2.5 py-1 text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                  onlyIncomplete
                    ? 'bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] font-semibold text-primary dark:text-[var(--gba-blue)]'
                    : 'font-medium text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                }`}
              >
                <span>未完成</span>
                <span className="tabular-nums opacity-85">{incompleteCount}</span>
              </button>
            </div>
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
              const isHighlighted = highlightedSubtaskId === child.id;
              return (
                <div
                  key={child.id}
                  ref={(el) => {
                    if (el) rowRefs.current.set(child.id, el);
                    else rowRefs.current.delete(child.id);
                  }}
                  data-testid={`drawer-subtask-row-${child.id}`}
                  data-focused-subtask={isHighlighted ? 'true' : 'false'}
                  className={`flex min-h-[49px] items-center gap-3 rounded-[2px] px-1.5 py-2 transition-colors ${
                    isHighlighted
                      ? 'bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] ring-1 ring-inset ring-primary/45'
                      : 'hover:bg-[var(--surface-hover)]'
                  }`}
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
                    ref={(el) => {
                      if (el) titleBtnRefs.current.set(child.id, el);
                      else titleBtnRefs.current.delete(child.id);
                    }}
                    type="button"
                    onClick={() => onSelectTask(child.id)}
                    className={`min-w-0 flex-1 truncate text-left text-[14.5px] font-medium hover:text-primary focus-visible:outline-none focus-visible:underline ${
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

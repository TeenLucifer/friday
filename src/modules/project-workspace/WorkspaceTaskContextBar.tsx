import { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, Power, Sparkles } from 'lucide-react';

import { useGroupChatOptional } from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import {
  SessionInlineRenameControl,
  TaskContextQuickActions,
  useResolvedTaskContext,
  useTasks,
} from '@/modules/tasks';
import type { LLMProvider, WorkbenchTaskStatus } from '@/shared/types';

const COLLAPSED_STORAGE_KEY = 'cloudcli.workspaceTaskContextBar.collapsed';

const STATUS_DOT: Record<WorkbenchTaskStatus, string> = {
  in_progress: 'bg-blue-500',
  done: 'bg-emerald-500',
  archived: 'bg-muted-foreground/60',
};

const STATUS_LABEL: Record<WorkbenchTaskStatus, string> = {
  in_progress: '进行中',
  done: '已完成',
  archived: '已归档',
};

function normalizeTaskStatus(status: unknown): WorkbenchTaskStatus {
  if (status === 'done') return 'done';
  if (status === 'archived') return 'archived';
  return 'in_progress';
}

function readInitialCollapsed(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function persistCollapsed(collapsed: boolean): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
    }
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export type WorkspaceTaskContextBarProps = {
  /** Explicit task ID owned by a specific terminal tab so split panes stay independent. */
  taskId?: string | null;
  /** Explicit node ID paired with `taskId`. */
  nodeId?: string | null;
  /** Bound session ID of the hosting terminal tab so users can inline-rename it in breadcrumb style. */
  sessionId?: string | null;
  /** Optional provider hint for the bound session. */
  sessionProvider?: LLMProvider | null;
  /** Optional explicit stop handler for Agent terminal tabs to terminate the backend CLI process and close the tab. */
  onStopProcess?: () => void;
};

/** Compact per-task context strip rendered at the top of a task terminal tab to manage its session name, linked dirs, folder and docs. */
export default function WorkspaceTaskContextBar({
  taskId,
  nodeId,
  sessionId,
  sessionProvider,
  onStopProcess,
}: WorkspaceTaskContextBarProps = {}) {
  const { getNodeLabel } = useNodes();
  const groupChat = useGroupChatOptional();
  const { setSelectedTaskId, setFocusedTask } = useTasks();
  const {
    selectedTask,
    parentTask,
    taskNodeId,
    isFriday,
    isRemoteTask,
    displayedRepos,
  } = useResolvedTaskContext(taskId, nodeId);

  const [collapsed, setCollapsed] = useState<boolean>(readInitialCollapsed);

  const trimmedSessionId = sessionId?.trim() || null;
  const matchedSession = useMemo(() => {
    if (!trimmedSessionId || !selectedTask) return null;
    return (
      selectedTask.sessions.find(
        (item) => item.id === trimmedSessionId && (!sessionProvider || item.provider === sessionProvider),
      )
      ?? selectedTask.sessions.find((item) => item.id === trimmedSessionId)
      ?? null
    );
  }, [selectedTask, sessionProvider, trimmedSessionId]);

  if (!selectedTask) {
    return null;
  }

  const remoteNodeLabel = isRemoteTask ? getNodeLabel(taskNodeId) : '';
  const safeStatus = normalizeTaskStatus(selectedTask.status);
  const resolvedSessionProvider: LLMProvider = matchedSession?.provider ?? sessionProvider ?? 'agy';
  const sessionFallbackTitle = trimmedSessionId ? trimmedSessionId.slice(0, 12) : '';
  const currentSessionLabel = matchedSession?.label?.trim() || sessionFallbackTitle;

  const handleToggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    persistCollapsed(next);
  };

  if (collapsed) {
    return (
      <div
        data-testid="workspace-task-context-bar"
        data-task-id={selectedTask.id}
        data-node-id={taskNodeId}
        data-collapsed="true"
        className="flex h-5 shrink-0 items-center justify-between border-b border-border/60 bg-background/95 px-2.5 text-[10px]"
      >
        <button
          type="button"
          onClick={handleToggleCollapsed}
          aria-label="展开任务上下文条"
          title="展开当前任务上下文条"
          className="flex min-w-0 items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
        >
          {isFriday ? (
            <Sparkles className="h-2.5 w-2.5 shrink-0 text-primary" />
          ) : (
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[safeStatus]}`} />
          )}
          <span className="truncate font-medium">
            {parentTask ? `${parentTask.title} / ${selectedTask.title}` : selectedTask.title}
            {trimmedSessionId && currentSessionLabel ? ` / ${currentSessionLabel}` : ''}
          </span>
          {displayedRepos.length > 0 && (
            <span className="shrink-0 font-mono text-[9px] text-muted-foreground/80">
              · {displayedRepos.length} 关联目录
            </span>
          )}
          <ChevronDown className="h-3 w-3 shrink-0" />
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="workspace-task-context-bar"
      data-task-id={selectedTask.id}
      data-node-id={taskNodeId}
      data-collapsed="false"
      className="relative z-20 flex h-8 shrink-0 items-center gap-2 border-b border-border/60 bg-background/95 px-2.5 text-[11px]"
    >
      <div className="flex max-w-[360px] shrink-0 items-center gap-1.5">
        {isRemoteTask && (
          <span
            title={`远程机器：${remoteNodeLabel}`}
            className="shrink-0 rounded bg-primary/15 px-1 py-0.5 font-mono text-[9px] font-medium text-primary"
          >
            {remoteNodeLabel}
          </span>
        )}
        {isFriday ? (
          <>
            <Sparkles className="h-3 w-3 shrink-0 text-primary" />
            <span className="truncate font-semibold text-foreground">
              {selectedTask.title}
            </span>
          </>
        ) : parentTask ? (
          <div className="flex min-w-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                if (setFocusedTask) setFocusedTask(parentTask.id, taskNodeId);
                else setSelectedTaskId(parentTask.id);
              }}
              title={`切回父任务：${parentTask.title}`}
              className="max-w-[110px] shrink-0 truncate text-muted-foreground transition-colors hover:text-foreground"
            >
              {parentTask.title}
            </button>
            <span className="shrink-0 text-muted-foreground/60">/</span>
            <span
              title={STATUS_LABEL[safeStatus]}
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[safeStatus]}`}
            />
            <span
              title={`${selectedTask.title} (${STATUS_LABEL[safeStatus]})`}
              className="min-w-0 truncate font-medium text-foreground"
            >
              {selectedTask.title}
            </span>
          </div>
        ) : (
          <>
            <span
              title={STATUS_LABEL[safeStatus]}
              className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[safeStatus]}`}
            />
            <span
              title={`${selectedTask.title} (${STATUS_LABEL[safeStatus]})`}
              className="truncate font-medium text-foreground"
            >
              {selectedTask.title}
            </span>
          </>
        )}

        {trimmedSessionId && (
          <>
            <span className="shrink-0 text-muted-foreground/50">/</span>
            <SessionInlineRenameControl
              taskId={selectedTask.id}
              nodeId={taskNodeId}
              sessionId={trimmedSessionId}
              provider={resolvedSessionProvider}
              currentLabel={currentSessionLabel}
              hasExplicitLabel={Boolean(matchedSession?.label?.trim())}
              fallbackTitle={sessionFallbackTitle}
              testIdPrefix="context-bar-session-rename"
              onRenamed={() => {
                void groupChat?.refreshMembers?.();
                void groupChat?.refreshChannels?.();
              }}
            />
          </>
        )}
      </div>

      <span className="h-3.5 w-px shrink-0 bg-border/70" />

      <TaskContextQuickActions taskId={selectedTask.id} nodeId={taskNodeId} />

      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        {onStopProcess && (
          <button
            type="button"
            data-testid="context-bar-stop-process-button"
            onClick={onStopProcess}
            title="停止后台 CLI 进程并关闭"
            aria-label="停止后台 CLI 进程并关闭"
            className="shrink-0 rounded p-0.5 text-muted-foreground/75 transition-colors hover:bg-destructive/15 hover:text-destructive"
          >
            <Power className="h-3 w-3" />
          </button>
        )}
        <button
          type="button"
          onClick={handleToggleCollapsed}
          title="收起任务上下文条"
          aria-label="收起任务上下文条"
          className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ChevronUp className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

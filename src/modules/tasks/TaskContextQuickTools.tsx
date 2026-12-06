import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  FileText,
  Folder,
  FolderGit2,
  Pencil,
  Plus,
} from 'lucide-react';

import { useTasks, type RepoGitSummary } from '@/modules/tasks/context/TasksContext';
import { isRemoteNodeId, LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import type { LLMProvider, WorkbenchRepoInfo, WorkbenchTask } from '@/shared/types';

const EMPTY_TASKS: WorkbenchTask[] = [];
const EMPTY_REPOS: WorkbenchRepoInfo[] = [];
const EMPTY_GIT_SUMMARIES: Record<string, RepoGitSummary> = {};

function normalizePathKey(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export type ResolvedTaskContext = {
  selectedTask: WorkbenchTask | null;
  parentTask: WorkbenchTask | null;
  taskNodeId: string;
  isFriday: boolean;
  isRemoteTask: boolean;
  availableRepos: WorkbenchRepoInfo[];
  workbenchRoot: string;
  repoGitSummaries: Record<string, RepoGitSummary>;
  displayedRepos: string[];
};

/** Resolves a task, its optional parent, and node-scoped repos/git summaries without switching activeNodeId. */
export function useResolvedTaskContext(
  taskId?: string | null,
  nodeId?: string | null,
): ResolvedTaskContext {
  const {
    tasks: activeNodeTasks,
    localFridayTask,
    activeNodeId,
    focusedNodeId,
    availableRepos: activeAvailableRepos,
    workbenchRoot: activeWorkbenchRoot,
    selectedTaskId,
    getNodeSnapshot,
    repoGitSummaries: activeRepoGitSummaries,
  } = useTasks();

  const hasExplicitTaskId = taskId !== undefined;
  const targetTaskId = hasExplicitTaskId ? (taskId?.trim() || null) : selectedTaskId;
  const effectiveNodeId = targetTaskId === '_friday'
    ? LOCAL_NODE_ID
    : normalizeNodeId(
      nodeId !== undefined && nodeId !== null
        ? nodeId
        : (hasExplicitTaskId ? activeNodeId : (focusedNodeId ?? activeNodeId)),
    );
  const focusedSnapshot = getNodeSnapshot?.(effectiveNodeId);
  const hasSnapshotData = Boolean(
    focusedSnapshot && (focusedSnapshot.tasks.length > 0 || focusedSnapshot.workbenchRoot),
  );
  const canFallbackToActiveNode = !getNodeSnapshot || effectiveNodeId === normalizeNodeId(activeNodeId);
  const tasks = hasSnapshotData
    ? focusedSnapshot!.tasks
    : (canFallbackToActiveNode ? activeNodeTasks : EMPTY_TASKS);
  const availableRepos = hasSnapshotData
    ? focusedSnapshot!.availableRepos
    : (canFallbackToActiveNode ? activeAvailableRepos : EMPTY_REPOS);
  const workbenchRoot = focusedSnapshot?.workbenchRoot || (canFallbackToActiveNode ? activeWorkbenchRoot : '');
  const repoGitSummaries = focusedSnapshot && Object.keys(focusedSnapshot.repoGitSummaries).length > 0
    ? focusedSnapshot.repoGitSummaries
    : (canFallbackToActiveNode ? activeRepoGitSummaries : EMPTY_GIT_SUMMARIES);

  const selectedTask = useMemo(() => {
    if (hasExplicitTaskId && !targetTaskId) {
      return null;
    }
    if (targetTaskId === '_friday' && localFridayTask) {
      return localFridayTask;
    }
    if (hasExplicitTaskId) {
      return tasks.find((task) => task.id === targetTaskId) ?? null;
    }
    return tasks.find((task) => task.id === targetTaskId) ?? tasks[0] ?? null;
  }, [hasExplicitTaskId, localFridayTask, targetTaskId, tasks]);

  const parentTask = useMemo(() => {
    if (!selectedTask?.parentId || selectedTask.id === '_friday') return null;
    const candidate = tasks.find((task) => task.id === selectedTask.parentId);
    if (!candidate || candidate.id === selectedTask.id || candidate.id === '_friday' || candidate.parentId) {
      return null;
    }
    return candidate;
  }, [selectedTask, tasks]);

  const displayedRepos = useMemo(() => {
    if (!selectedTask) return [];
    const merged: string[] = [];
    const seen = new Set<string>();
    const appendRepo = (repo: string) => {
      const key = repo.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(repo);
    };
    for (const repo of selectedTask.repos) {
      appendRepo(repo);
    }
    if (parentTask) {
      for (const repo of parentTask.repos) {
        appendRepo(repo);
      }
    }
    return merged;
  }, [parentTask, selectedTask]);

  const isFriday = selectedTask?.id === '_friday';
  const taskNodeId = isFriday ? LOCAL_NODE_ID : effectiveNodeId;
  const isRemoteTask = isRemoteNodeId(taskNodeId);

  return {
    selectedTask,
    parentTask,
    taskNodeId,
    isFriday,
    isRemoteTask,
    availableRepos,
    workbenchRoot,
    repoGitSummaries,
    displayedRepos,
  };
}

export type SessionInlineRenameControlProps = {
  taskId: string;
  nodeId: string;
  sessionId: string;
  provider?: LLMProvider | null;
  /** Live display label currently shown for this session. */
  currentLabel: string;
  /** Whether the binding currently has an explicit user-provided label. */
  hasExplicitLabel?: boolean;
  /** Fallback title when the user clears the label. */
  fallbackTitle?: string;
  /** Optional prefix for `data-testid` (`${prefix}-trigger` / `${prefix}-input`). */
  testIdPrefix?: string;
  /** Optional class override for the trigger label text. */
  triggerClassName?: string;
  /** Optional class override for the inline input element. */
  inputClassName?: string;
  /** Optional callback invoked after a successful rename (e.g. to refresh chat members/channels). */
  onRenamed?: (nextTitle: string) => void;
};

/** Shared IME-safe inline session rename control used in both CLI terminal bars and DM channel headers. */
export function SessionInlineRenameControl({
  taskId,
  nodeId,
  sessionId,
  provider,
  currentLabel,
  hasExplicitLabel = true,
  fallbackTitle,
  testIdPrefix = 'context-bar-session-rename',
  triggerClassName = 'text-[11px] text-muted-foreground hover:bg-accent/70 hover:text-foreground',
  inputClassName = 'h-5 w-36 max-w-[180px] text-[11px]',
  onRenamed,
}: SessionInlineRenameControlProps) {
  const { renameSession, workspaceActions } = useTasks();
  const isFriday = taskId === '_friday';
  const resolvedNodeId = isFriday ? LOCAL_NODE_ID : normalizeNodeId(nodeId);
  const isRemote = isRemoteNodeId(resolvedNodeId);
  const resolvedProvider: LLMProvider = provider ?? 'agy';
  const safeFallback = fallbackTitle?.trim() || sessionId.slice(0, 12);
  const editKey = `${resolvedNodeId}:${taskId}:${resolvedProvider}:${sessionId}`;

  const [activeEditKey, setActiveEditKey] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const isImeComposingRef = useRef(false);
  const skipBlurCommitRef = useRef(false);

  const isEditing = activeEditKey === editKey;

  useEffect(() => {
    if (!isEditing) return;
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [isEditing]);

  const beginRename = () => {
    isImeComposingRef.current = false;
    skipBlurCommitRef.current = false;
    setActiveEditKey(editKey);
    setDraft(currentLabel);
  };

  const cancelRename = () => {
    isImeComposingRef.current = false;
    setActiveEditKey(null);
    setDraft('');
  };

  const commitRename = async () => {
    if (!isEditing) return;
    const trimmed = draft.trim();
    const initial = currentLabel.trim();
    isImeComposingRef.current = false;
    setActiveEditKey(null);
    setDraft('');

    if (!trimmed && !hasExplicitLabel) return;
    if (trimmed && trimmed === initial) return;
    if (typeof renameSession !== 'function') return;

    try {
      const updatedTask = isRemote
        ? await renameSession(taskId, sessionId, trimmed, resolvedProvider, resolvedNodeId)
        : isFriday
          ? await renameSession(taskId, sessionId, trimmed, resolvedProvider, LOCAL_NODE_ID)
          : await renameSession(taskId, sessionId, trimmed, resolvedProvider);
      const updatedBinding = updatedTask?.sessions?.find(
        (item) => item.id === sessionId && item.provider === resolvedProvider,
      ) ?? updatedTask?.sessions?.find((item) => item.id === sessionId);
      const nextTabTitle = updatedBinding?.label?.trim() || trimmed || safeFallback;
      workspaceActions.syncSessionTabTitle?.({
        sessionId,
        title: nextTabTitle,
        provider: resolvedProvider,
        nodeId: resolvedNodeId,
      });
      onRenamed?.(nextTabTitle);
    } catch {
      // TasksContext rolls back via fetchTasksForNode on failure.
    }
  };

  if (isEditing) {
    return (
      <input
        ref={inputRef}
        type="text"
        data-testid={`${testIdPrefix}-input`}
        aria-label="编辑当前会话名称"
        placeholder={safeFallback}
        value={draft}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => setDraft(event.target.value)}
        onCompositionStart={() => {
          isImeComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          isImeComposingRef.current = false;
        }}
        onKeyDown={(event) => {
          if (
            event.key === 'Enter'
            && (isImeComposingRef.current || event.nativeEvent.isComposing || event.keyCode === 229)
          ) {
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            skipBlurCommitRef.current = true;
            void commitRename();
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            skipBlurCommitRef.current = true;
            cancelRename();
          }
        }}
        onBlur={() => {
          if (skipBlurCommitRef.current) {
            skipBlurCommitRef.current = false;
            return;
          }
          void commitRename();
        }}
        className={`rounded border border-primary/50 bg-background px-1.5 text-foreground outline-none focus:border-primary ${inputClassName}`}
      />
    );
  }

  return (
    <button
      type="button"
      data-testid={`${testIdPrefix}-trigger`}
      aria-label={`编辑会话名：${currentLabel}`}
      title={`${currentLabel} · 点击修改会话名`}
      onClick={(event) => {
        event.stopPropagation();
        beginRename();
      }}
      className={`group/sess inline-flex max-w-[180px] min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 ${triggerClassName}`}
    >
      <span className="truncate">{currentLabel}</span>
      <Pencil className="h-2.5 w-2.5 shrink-0 opacity-0 transition-opacity group-hover/sess:opacity-100 group-focus-visible/sess:opacity-100" />
    </button>
  );
}

export type TaskContextQuickActionsProps = {
  taskId: string;
  nodeId?: string | null;
  /** Aligns the "+ Repo" popover to the right edge when mounted inside narrow right-aligned headers. */
  popoverAlign?: 'left' | 'right';
  /** `'project'` adapts labels to "项目目录" and hides personal `AGENTS.md` / `memory` shortcuts for project group headers. */
  mode?: 'default' | 'project';
  className?: string;
};

/** Compact repo pills, + Repo binding popover, and folder / AGENTS.md / README(memory) shortcuts shared across CLI and project group headers. */
export function TaskContextQuickActions({
  taskId,
  nodeId,
  popoverAlign = 'left',
  mode = 'default',
  className = '',
}: TaskContextQuickActionsProps) {
  const {
    activeRepoDrawer,
    toggleRepoDrawer,
    toggleRepoByName,
    updateTask,
    workspaceActions,
  } = useTasks();

  const {
    selectedTask,
    parentTask,
    taskNodeId,
    isFriday,
    isRemoteTask,
    availableRepos,
    workbenchRoot,
    repoGitSummaries,
    displayedRepos,
  } = useResolvedTaskContext(taskId, nodeId);

  const [repoPopoverOpen, setRepoPopoverOpen] = useState(false);
  const [popoverTaskId, setPopoverTaskId] = useState<string | null>(null);
  const popoverContainerRef = useRef<HTMLDivElement>(null);

  const isPopoverVisible = repoPopoverOpen && popoverTaskId === selectedTask?.id;

  useEffect(() => {
    if (!isPopoverVisible) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!popoverContainerRef.current?.contains(event.target as Node)) {
        setRepoPopoverOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setRepoPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isPopoverVisible]);

  const repoPathByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const repo of availableRepos) {
      map.set(repo.name.toLowerCase(), repo.path);
    }
    return map;
  }, [availableRepos]);

  if (!selectedTask) {
    return null;
  }

  const activeDrawerKey = activeRepoDrawer && normalizeNodeId(activeRepoDrawer.nodeId) === taskNodeId
    ? normalizePathKey(activeRepoDrawer.path)
    : null;
  const taskDirActive = Boolean(activeDrawerKey && normalizePathKey(selectedTask.taskDir) === activeDrawerKey);
  const selectedRepoKeys = new Set(selectedTask.repos.map((repo) => repo.toLowerCase()));
  const parentRepoKeys = new Set((parentTask?.repos ?? []).map((repo) => repo.toLowerCase()));

  const isRepoDrawerActive = (repoName: string): boolean => {
    if (!activeDrawerKey) return false;
    const targetPath = repoPathByName.get(repoName.toLowerCase())
      ?? (workbenchRoot ? `${workbenchRoot.replace(/[\\/]+$/, '')}/${repoName}` : '');
    return Boolean(targetPath && normalizePathKey(targetPath) === activeDrawerKey);
  };

  const handleToggleRepoBinding = (repoName: string) => {
    const targetKey = repoName.toLowerCase();
    const exists = selectedTask.repos.some((repo) => repo.toLowerCase() === targetKey);
    const nextRepos = exists
      ? selectedTask.repos.filter((repo) => repo.toLowerCase() !== targetKey)
      : [...selectedTask.repos, repoName];
    if (isRemoteTask) {
      void updateTask(selectedTask.id, { repos: nextRepos }, taskNodeId);
    } else {
      void updateTask(selectedTask.id, { repos: nextRepos });
    }
  };

  const neutralPillClass =
    'border-border/80 bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground';

  return (
    <div data-testid="task-context-quick-actions" className={`flex min-w-0 items-center gap-1.5 ${className}`}>
      <div className="flex min-w-0 items-center gap-1">
        {displayedRepos.length > 0 && (
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {displayedRepos.map((repo) => {
              const active = isRepoDrawerActive(repo);
              const git = repoGitSummaries[repo.toLowerCase()];
              const gitTooltip = git
                ? `${repo} (${git.branch || 'git'}) · +${git.added} ~${git.modified} -${git.deleted}`
                : `打开 ${repo} 文件栏`;
              return (
                <button
                  key={repo}
                  type="button"
                  onClick={() => (isRemoteTask ? toggleRepoByName(repo, taskNodeId) : toggleRepoByName(repo))}
                  title={gitTooltip}
                  className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                    active
                      ? 'border-primary bg-primary/15 text-primary'
                      : neutralPillClass
                  }`}
                >
                  <FolderGit2 className="h-2.5 w-2.5 shrink-0" />
                  <span>{repo}</span>
                  {git && git.total > 0 && (
                    <span className="rounded bg-amber-500/15 px-1 text-[9px] font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                      {git.total}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        <div ref={popoverContainerRef} className="relative shrink-0">
          <button
            type="button"
            title="关联目录"
            aria-label="关联目录"
            aria-expanded={isPopoverVisible}
            onClick={() => {
              if (isPopoverVisible) {
                setRepoPopoverOpen(false);
              } else {
                setPopoverTaskId(selectedTask.id);
                setRepoPopoverOpen(true);
              }
            }}
            className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
              isPopoverVisible
                ? 'border-primary bg-primary/15 text-primary'
                : 'border-dashed border-border/80 bg-card/70 text-muted-foreground hover:border-primary/50 hover:text-foreground'
            }`}
          >
            <Plus className="h-2.5 w-2.5 shrink-0" />
            {displayedRepos.length === 0 && <span>关联目录</span>}
          </button>

          {isPopoverVisible && (
            <div
              role="dialog"
              aria-label="管理关联目录"
              className={`absolute top-full z-50 mt-1 w-56 rounded-lg border border-border bg-popover p-1.5 shadow-lg ${
                popoverAlign === 'right' ? 'right-0' : 'left-0'
              }`}
            >
              <div className="mb-1 flex items-center justify-between px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                <span>关联目录</span>
                <span className="font-mono tabular-nums">{selectedTask.repos.length}</span>
              </div>
              {availableRepos.length === 0 ? (
                <p className="px-1.5 py-2 text-center text-[11px] text-muted-foreground">暂无可选目录</p>
              ) : (
                <div className="max-h-56 space-y-0.5 overflow-y-auto">
                  {availableRepos.map((repo) => {
                    const key = repo.name.toLowerCase();
                    const checked = selectedRepoKeys.has(key);
                    const inheritedOnly = !checked && parentRepoKeys.has(key);
                    const git = repoGitSummaries[key];
                    return (
                      <button
                        key={repo.name}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={checked}
                        onClick={() => handleToggleRepoBinding(repo.name)}
                        className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] transition-colors ${
                          checked
                            ? 'bg-primary/10 text-foreground'
                            : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground'
                        }`}
                      >
                        <span
                          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${
                            checked
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border bg-background'
                          }`}
                        >
                          {checked && <Check className="h-2.5 w-2.5" />}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-[10px]">{repo.name}</span>
                        {inheritedOnly && (
                          <span className="shrink-0 rounded bg-muted px-1 text-[9px] text-muted-foreground">
                            父任务
                          </span>
                        )}
                        {git && git.total > 0 && (
                          <span className="shrink-0 rounded bg-amber-500/15 px-1 font-mono text-[9px] font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                            {git.total}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <span className="h-3.5 w-px shrink-0 bg-border/70" />

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => toggleRepoDrawer(
            isRemoteTask
              ? { name: `tasks/${selectedTask.id}`, path: selectedTask.taskDir, nodeId: taskNodeId }
              : { name: `tasks/${selectedTask.id}`, path: selectedTask.taskDir },
          )}
          title={mode === 'project' ? `打开项目目录：${selectedTask.taskDir}` : `打开任务工作目录：${selectedTask.taskDir}`}
          className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
            taskDirActive
              ? 'border-primary bg-primary/15 text-primary'
              : neutralPillClass
          }`}
        >
          <Folder className="h-2.5 w-2.5 shrink-0" />
          {mode === 'project' ? '项目目录' : '任务目录'}
        </button>

        {mode === 'project' ? (
          <button
            type="button"
            onClick={() => (
              isRemoteTask
                ? workspaceActions.openTaskFile(selectedTask.readmePath, taskNodeId)
                : workspaceActions.openTaskFile(selectedTask.readmePath)
            )}
            title={selectedTask.readmePath}
            className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${neutralPillClass}`}
          >
            <FileText className="h-2.5 w-2.5 shrink-0" />
            README
          </button>
        ) : isFriday ? (
          <>
            <button
              type="button"
              onClick={() => workspaceActions.openTaskFile(`${selectedTask.taskDir.replace(/[\\/]+$/, '')}/AGENTS.md`)}
              title={`${selectedTask.taskDir}/AGENTS.md`}
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${neutralPillClass}`}
            >
              <FileText className="h-2.5 w-2.5 shrink-0" />
              AGENTS.md
            </button>
            <button
              type="button"
              onClick={() => workspaceActions.openTaskFile(`${selectedTask.taskDir.replace(/[\\/]+$/, '')}/memory.md`)}
              title={`${selectedTask.taskDir}/memory.md`}
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${neutralPillClass}`}
            >
              <FileText className="h-2.5 w-2.5 shrink-0" />
              memory
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => {
                const agentsPath = `${selectedTask.taskDir.replace(/[\\/]+$/, '')}/AGENTS.md`;
                if (isRemoteTask) {
                  workspaceActions.openTaskFile(agentsPath, taskNodeId);
                } else {
                  workspaceActions.openTaskFile(agentsPath);
                }
              }}
              title={`${selectedTask.taskDir}/AGENTS.md`}
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${neutralPillClass}`}
            >
              <FileText className="h-2.5 w-2.5 shrink-0" />
              AGENTS.md
            </button>
            <button
              type="button"
              onClick={() => (
                isRemoteTask
                  ? workspaceActions.openTaskFile(selectedTask.readmePath, taskNodeId)
                  : workspaceActions.openTaskFile(selectedTask.readmePath)
              )}
              title={selectedTask.readmePath}
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${neutralPillClass}`}
            >
              <FileText className="h-2.5 w-2.5 shrink-0" />
              README
            </button>
          </>
        )}
      </div>
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  FileText,
  Folder,
  FolderGit2,
  Pencil,
  Plus,
  X,
} from 'lucide-react';

import { useNodes } from '@/modules/nodes';
import { FolderBrowserModal } from '@/shared/folder-browser';
import { useTasks, type RepoGitSummary } from '@/modules/tasks/context/TasksContext';
import { getRepoDisplayLabel, resolveRepoPath } from '@/modules/tasks/utils/taskBoardApi';
import {
  isLocalNode,
  isRemoteNode,
  normalizePathKey,
  normalizePeerId,
} from '@/shared/nodeRouting';
import type { LLMProvider, WorkbenchRepoInfo, WorkbenchTask } from '@/shared/types';

const EMPTY_TASKS: WorkbenchTask[] = [];
const EMPTY_REPOS: WorkbenchRepoInfo[] = [];
const EMPTY_GIT_SUMMARIES: Record<string, RepoGitSummary> = {};

function normalizeSelectedRepoPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '/' || /^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return trimmed;
  }
  return trimmed.replace(/[\\/]+$/, '');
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
  const effectiveNodeId = normalizePeerId(
    nodeId !== undefined && nodeId !== null
      ? nodeId
      : (hasExplicitTaskId ? activeNodeId : (focusedNodeId ?? activeNodeId)),
  );
  const focusedSnapshot = getNodeSnapshot?.(effectiveNodeId);
  const hasSnapshotData = Boolean(
    focusedSnapshot && (focusedSnapshot.tasks.length > 0 || focusedSnapshot.workbenchRoot),
  );
  const canFallbackToActiveNode = !getNodeSnapshot || effectiveNodeId === normalizePeerId(activeNodeId);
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
    if (targetTaskId === '_friday' && isLocalNode(effectiveNodeId) && localFridayTask) {
      return localFridayTask;
    }
    if (hasExplicitTaskId) {
      return tasks.find((task) => task.id === targetTaskId) ?? null;
    }
    return tasks.find((task) => task.id === targetTaskId) ?? tasks[0] ?? null;
  }, [effectiveNodeId, hasExplicitTaskId, localFridayTask, targetTaskId, tasks]);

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
      const resolved = resolveRepoPath(repo, availableRepos, workbenchRoot) || repo;
      const key = normalizePathKey(resolved);
      if (!key || seen.has(key)) return;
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
  }, [availableRepos, parentTask, selectedTask, workbenchRoot]);

  const isFriday = selectedTask?.id === '_friday';
  const taskNodeId = effectiveNodeId;
  const isRemoteTask = isRemoteNode(taskNodeId);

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
  /** Disables inline session renaming (e.g. when owning peer is offline). */
  disabled?: boolean;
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
  disabled = false,
}: SessionInlineRenameControlProps) {
  const { renameSession, workspaceActions } = useTasks();
  const { isNodeOffline: checkNodeOffline } = useNodes();
  const resolvedNodeId = normalizePeerId(nodeId);
  const isNodeOffline = checkNodeOffline(resolvedNodeId);
  const isDisabled = disabled || isNodeOffline;
  const resolvedProvider: LLMProvider = provider ?? 'agy';
  const safeFallback = fallbackTitle?.trim() || sessionId.slice(0, 12);
  const editKey = `${resolvedNodeId}:${taskId}:${resolvedProvider}:${sessionId}`;

  const [activeEditKey, setActiveEditKey] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const isImeComposingRef = useRef(false);
  const skipBlurCommitRef = useRef(false);

  const isEditing = !isDisabled && activeEditKey === editKey;

  useEffect(() => {
    if (!isEditing) return;
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [isEditing]);

  const beginRename = () => {
    if (isDisabled) return;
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
      const updatedTask = await renameSession(taskId, sessionId, trimmed, resolvedProvider, resolvedNodeId);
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
      disabled={isDisabled}
      aria-label={`编辑会话名：${currentLabel}`}
      title={isDisabled ? `${currentLabel}（节点离线，暂不支持修改）` : `${currentLabel} · 点击修改会话名`}
      onClick={(event) => {
        event.stopPropagation();
        if (isDisabled) return;
        beginRename();
      }}
      className={`group/sess inline-flex max-w-[180px] min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 ${
        isDisabled ? 'cursor-not-allowed opacity-75' : ''
      } ${triggerClassName}`}
    >
      <span className="truncate">{currentLabel}</span>
      {!isDisabled && (
        <Pencil className="h-2.5 w-2.5 shrink-0 opacity-0 transition-opacity group-hover/sess:opacity-100 group-focus-visible/sess:opacity-100" />
      )}
    </button>
  );
}

export type TaskContextDirectoryTarget = {
  name: string;
  path: string;
  nodeId: string;
  kind: 'project-dir' | 'repo';
  repoName?: string;
};

export type TaskContextQuickActionsProps = {
  taskId: string;
  nodeId?: string | null;
  /** Aligns the "+ Repo" popover to the right edge when mounted inside narrow right-aligned headers. */
  popoverAlign?: 'left' | 'right';
  /** `'project'` adapts labels to "项目目录" and hides personal `AGENTS.md` / `memory` shortcuts for project group headers. */
  mode?: 'default' | 'project';
  /** Optional override for opening project dir / repo pills (e.g. project group right-hand Files tab instead of floating left drawer). */
  onOpenDirectoryTarget?: (target: TaskContextDirectoryTarget) => void;
  /** Optional active path highlight when directory browsing is hosted outside `activeRepoDrawer`. */
  activeDirectoryPath?: string | null;
  className?: string;
};

/** Compact repo pills, filesystem folder picker modal, and folder / AGENTS.md / README(memory) shortcuts shared across CLI and project group headers. */
export function TaskContextQuickActions({
  taskId,
  nodeId,
  mode = 'default',
  onOpenDirectoryTarget,
  activeDirectoryPath = null,
  className = '',
}: TaskContextQuickActionsProps) {
  const {
    activeRepoDrawer,
    toggleRepoDrawer,
    toggleRepoByName,
    updateTask,
    workspaceActions,
  } = useTasks();
  const { isNodeOffline: checkNodeOffline } = useNodes();

  const {
    selectedTask,
    taskNodeId,
    isFriday,
    availableRepos,
    workbenchRoot,
    repoGitSummaries,
    displayedRepos,
  } = useResolvedTaskContext(taskId, nodeId);

  const isNodeOffline = checkNodeOffline(taskNodeId);

  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false);
  const [folderBrowserTaskId, setFolderBrowserTaskId] = useState<string | null>(null);

  const isFolderBrowserVisible = !isNodeOffline && folderBrowserOpen && folderBrowserTaskId === selectedTask?.id;

  if (!selectedTask) {
    return null;
  }

  const activeDrawerKey = onOpenDirectoryTarget
    ? (activeDirectoryPath ? normalizePathKey(activeDirectoryPath) : null)
    : (activeRepoDrawer && normalizePeerId(activeRepoDrawer.nodeId) === taskNodeId
        ? normalizePathKey(activeRepoDrawer.path)
        : null);
  const taskDirActive = Boolean(activeDrawerKey && normalizePathKey(selectedTask.taskDir) === activeDrawerKey);
  const selectedRepoKeys = new Set(
    selectedTask.repos.map((repo) => normalizePathKey(resolveRepoPath(repo, availableRepos, workbenchRoot) || repo)),
  );

  const isRepoDrawerActive = (repoName: string): boolean => {
    if (!activeDrawerKey) return false;
    const targetPath = resolveRepoPath(repoName, availableRepos, workbenchRoot);
    return Boolean(targetPath && normalizePathKey(targetPath) === activeDrawerKey);
  };

  const persistRepos = (nextRepos: string[]) => {
    if (isNodeOffline) return;
    void updateTask(selectedTask.id, { repos: nextRepos }, taskNodeId);
  };

  const handleFolderSelected = (folderPath: string) => {
    setFolderBrowserOpen(false);
    if (isNodeOffline) return;
    const cleaned = normalizeSelectedRepoPath(folderPath);
    if (!cleaned) return;
    const targetKey = normalizePathKey(cleaned);
    if (selectedRepoKeys.has(targetKey)) {
      return;
    }
    const matchedRepo = availableRepos.find((item) => normalizePathKey(item.path) === targetKey);
    const nextEntry = matchedRepo?.name ?? cleaned;
    persistRepos([...selectedTask.repos, nextEntry]);
  };

  const handleRemoveRepoBinding = (repoToRemove: string) => {
    if (isNodeOffline) return;
    const removeKey = normalizePathKey(resolveRepoPath(repoToRemove, availableRepos, workbenchRoot) || repoToRemove);
    const nextRepos = selectedTask.repos.filter((repo) => {
      const repoKey = normalizePathKey(resolveRepoPath(repo, availableRepos, workbenchRoot) || repo);
      return repoKey !== removeKey;
    });
    if (nextRepos.length === selectedTask.repos.length) return;
    persistRepos(nextRepos);
  };

  const neutralPillClass = isNodeOffline
    ? 'bg-[var(--surface-bubble)] text-muted-foreground/60 cursor-not-allowed opacity-60'
    : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground';

  return (
    <div
      data-testid="task-context-quick-actions"
      data-node-offline={isNodeOffline ? 'true' : 'false'}
      className={`flex min-w-0 items-center gap-1.5 ${className}`}
    >
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          disabled={isNodeOffline}
          title={isNodeOffline ? '节点离线，暂不支持关联目录' : '关联目录'}
          aria-label="关联目录"
          onClick={() => {
            if (isNodeOffline) return;
            setFolderBrowserTaskId(selectedTask.id);
            setFolderBrowserOpen(true);
          }}
          className={`inline-flex h-6 shrink-0 items-center rounded-md text-[10px] leading-none transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            displayedRepos.length > 0 ? 'w-6 justify-center px-0' : 'gap-0.5 px-2'
          } ${
            isFolderBrowserVisible
              ? 'bg-primary/15 text-primary'
              : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
          }`}
        >
          <Plus className="h-2.5 w-2.5 shrink-0" />
          {displayedRepos.length === 0 && <span>关联目录</span>}
        </button>

        {displayedRepos.length > 0 && (
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {displayedRepos.map((repo) => {
              const active = isRepoDrawerActive(repo);
              const displayLabel = getRepoDisplayLabel(repo);
              const resolvedPath = resolveRepoPath(repo, availableRepos, workbenchRoot) || repo;
              const repoKey = normalizePathKey(resolvedPath);
              const isOwnRepo = selectedRepoKeys.has(repoKey);
              const git = repoGitSummaries[repo.toLowerCase()];
              const gitTooltip = isNodeOffline
                ? '节点离线，暂不支持浏览远端目录'
                : git
                  ? `${resolvedPath} (${git.branch || 'git'}) · +${git.added} ~${git.modified} -${git.deleted}`
                  : `打开 ${resolvedPath} 文件栏`;
              return (
                <div
                  key={repo}
                  data-testid="task-repo-pill"
                  className="group/repo relative inline-flex shrink-0 items-center"
                >
                  <button
                    type="button"
                    disabled={isNodeOffline}
                    onClick={() => {
                      if (isNodeOffline) return;
                      if (onOpenDirectoryTarget) {
                        onOpenDirectoryTarget({
                          name: displayLabel,
                          path: resolvedPath,
                          nodeId: taskNodeId,
                          kind: 'repo',
                          repoName: repo,
                        });
                        return;
                      }
                      toggleRepoByName(repo, taskNodeId);
                    }}
                    title={gitTooltip}
                    className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 font-mono text-[10px] leading-none transition-colors ${
                      active && !isNodeOffline
                        ? 'bg-primary/15 text-primary'
                        : neutralPillClass
                    }`}
                  >
                    <FolderGit2 className="h-2.5 w-2.5 shrink-0" />
                    <span>{displayLabel}</span>
                    {git && git.total > 0 && (
                      <span
                        className={`rounded bg-amber-500/15 px-1 text-[9px] font-semibold tabular-nums text-amber-600 dark:text-amber-400 ${
                          isOwnRepo && !isNodeOffline
                            ? 'transition-opacity group-focus-within/repo:opacity-0 group-hover/repo:opacity-0'
                            : ''
                        }`}
                      >
                        {git.total}
                      </span>
                    )}
                  </button>
                  {isOwnRepo && (
                    <button
                      type="button"
                      disabled={isNodeOffline}
                      data-testid={`task-repo-remove-${displayLabel}`}
                      title={isNodeOffline ? '节点离线，暂不支持移除关联目录' : `移除关联目录：${resolvedPath}`}
                      aria-label="移除关联目录"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (isNodeOffline) return;
                        handleRemoveRepoBinding(repo);
                      }}
                      className={`pointer-events-none absolute right-0.5 top-1/2 inline-flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded-md border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] text-muted-foreground opacity-0 shadow-sm transition-opacity ${
                        isNodeOffline
                          ? 'hidden'
                          : 'hover:border-destructive/30 hover:bg-destructive/15 hover:text-destructive focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/repo:pointer-events-auto group-hover/repo:opacity-100 group-focus-within/repo:pointer-events-auto group-focus-within/repo:opacity-100'
                      }`}
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <FolderBrowserModal
        isOpen={isFolderBrowserVisible}
        nodeId={taskNodeId}
        initialPath={workbenchRoot || '~'}
        title="选择关联目录"
        onClose={() => setFolderBrowserOpen(false)}
        onFolderSelected={handleFolderSelected}
      />

      <span className="h-3.5 w-px shrink-0 bg-[var(--surface-hairline)]" />

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          disabled={isNodeOffline}
          onClick={() => {
            if (isNodeOffline) return;
            if (onOpenDirectoryTarget) {
              onOpenDirectoryTarget({
                name: '项目目录',
                path: selectedTask.taskDir,
                nodeId: taskNodeId,
                kind: 'project-dir',
              });
              return;
            }
            toggleRepoDrawer({
              name: `tasks/${selectedTask.id}`,
              path: selectedTask.taskDir,
              nodeId: taskNodeId,
            });
          }}
          title={
            isNodeOffline
              ? '节点离线，暂不支持打开远端目录'
              : mode === 'project'
                ? `打开项目目录：${selectedTask.taskDir}`
                : `打开任务工作目录：${selectedTask.taskDir}`
          }
          className={`inline-flex h-6 items-center gap-1 rounded-md px-2 font-mono text-[10px] leading-none transition-colors ${
            taskDirActive && !isNodeOffline
              ? 'bg-primary/15 text-primary'
              : neutralPillClass
          }`}
        >
          <Folder className="h-2.5 w-2.5 shrink-0" />
          {mode === 'project' ? '项目目录' : '任务目录'}
        </button>

        {mode === 'project' ? (
          !onOpenDirectoryTarget ? (
            <button
              type="button"
              disabled={isNodeOffline}
              onClick={() => {
                if (isNodeOffline) return;
                workspaceActions.openTaskFile(selectedTask.readmePath, taskNodeId);
              }}
              title={isNodeOffline ? '节点离线，暂不支持打开远端文件' : selectedTask.readmePath}
              className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[10px] leading-none transition-colors ${neutralPillClass}`}
            >
              <FileText className="h-2.5 w-2.5 shrink-0" />
              README
            </button>
          ) : null
        ) : isFriday ? (
          <>
            <button
              type="button"
              disabled={isNodeOffline}
              onClick={() => {
                if (isNodeOffline) return;
                workspaceActions.openTaskFile(`${selectedTask.taskDir.replace(/[\\/]+$/, '')}/AGENTS.md`, taskNodeId);
              }}
              title={isNodeOffline ? '节点离线，暂不支持打开远端文件' : `${selectedTask.taskDir}/AGENTS.md`}
              className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[10px] leading-none transition-colors ${neutralPillClass}`}
            >
              <FileText className="h-2.5 w-2.5 shrink-0" />
              AGENTS.md
            </button>
            <button
              type="button"
              disabled={isNodeOffline}
              onClick={() => {
                if (isNodeOffline) return;
                workspaceActions.openTaskFile(`${selectedTask.taskDir.replace(/[\\/]+$/, '')}/memory.md`, taskNodeId);
              }}
              title={isNodeOffline ? '节点离线，暂不支持打开远端文件' : `${selectedTask.taskDir}/memory.md`}
              className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[10px] leading-none transition-colors ${neutralPillClass}`}
            >
              <FileText className="h-2.5 w-2.5 shrink-0" />
              memory
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              disabled={isNodeOffline}
              onClick={() => {
                if (isNodeOffline) return;
                const agentsPath = `${selectedTask.taskDir.replace(/[\\/]+$/, '')}/AGENTS.md`;
                workspaceActions.openTaskFile(agentsPath, taskNodeId);
              }}
              title={isNodeOffline ? '节点离线，暂不支持打开远端文件' : `${selectedTask.taskDir}/AGENTS.md`}
              className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[10px] leading-none transition-colors ${neutralPillClass}`}
            >
              <FileText className="h-2.5 w-2.5 shrink-0" />
              AGENTS.md
            </button>
            <button
              type="button"
              disabled={isNodeOffline}
              onClick={() => {
                if (isNodeOffline) return;
                workspaceActions.openTaskFile(selectedTask.readmePath, taskNodeId);
              }}
              title={isNodeOffline ? '节点离线，暂不支持打开远端文件' : selectedTask.readmePath}
              className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[10px] leading-none transition-colors ${neutralPillClass}`}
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

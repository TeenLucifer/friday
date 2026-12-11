import { useMemo } from 'react';
import { FileText, FolderGit2 } from 'lucide-react';

import type {
  RepoGitSummary,
  TaskRepoDrawerTarget,
  TaskWorkspaceActions,
} from '@/modules/tasks/context/TasksContext';
import {
  getRepoDisplayLabel,
  resolveRepoPath,
  type ExtendedWorkbenchTask,
} from '@/modules/tasks/utils/taskBoardApi';
import { isCoordinatorTaskId, normalizePathKey } from '@/shared/nodeRouting';
import type { WorkbenchRepoInfo } from '@/shared/types';
import { PixelFolderIcon } from '@/shared/ui';

function getDocSortRank(fileName: string): number {
  const lower = fileName.toLowerCase();
  if (lower === 'readme.md') return 0;
  if (lower === 'summary.md') return 1;
  return 2;
}

function getArtifactName(artifact: { path: string; label?: string }): string {
  const label = artifact.label?.trim();
  if (label) return label;
  return artifact.path.replace(/\\/g, '/').split('/').pop() || artifact.path;
}

export type TaskArtifactsSectionProps = {
  task: ExtendedWorkbenchTask;
  taskNodeId: string;
  isTopLevelProject: boolean;
  availableRepos: WorkbenchRepoInfo[];
  workbenchRoot: string;
  activeRepoDrawer: TaskRepoDrawerTarget | null;
  repoGitSummaries: Record<string, RepoGitSummary>;
  editingRepos: boolean;
  savingRepos: boolean;
  readOnly?: boolean;
  workspaceActions: TaskWorkspaceActions;
  onToggleEditRepos: () => void;
  onToggleLinkedRepo: (repoName: string) => void;
  onToggleRepoByName: (repoName: string) => void;
  onToggleRepoDrawer: (target: TaskRepoDrawerTarget) => void;
};

/** Linked code repositories, standard project docs, and artifact chips inside TaskDetailDrawer. */
export function TaskArtifactsSection({
  task,
  taskNodeId,
  isTopLevelProject,
  availableRepos,
  workbenchRoot,
  activeRepoDrawer,
  repoGitSummaries,
  editingRepos,
  savingRepos,
  readOnly = false,
  workspaceActions,
  onToggleEditRepos,
  onToggleLinkedRepo,
  onToggleRepoByName,
  onToggleRepoDrawer,
}: TaskArtifactsSectionProps) {
  const rootDocFiles = useMemo(() => {
    const isCoordinator = isCoordinatorTaskId(task.id);
    const seenPaths = new Set<string>();
    const filtered = (task.files ?? []).filter((file) => {
      const normalizedRel = (file.relativePath || file.name || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      if (!normalizedRel || normalizedRel.includes('/')) return false;
      const lowerName = (file.name || normalizedRel).toLowerCase();
      if (lowerName === 'task.yaml') return false;
      if (!isCoordinator && lowerName === 'agents.md') return false;
      const pathKey = normalizePathKey(file.path);
      if (!pathKey || seenPaths.has(pathKey)) return false;
      seenPaths.add(pathKey);
      return true;
    });

    return filtered.sort((a, b) => {
      const rankDiff = getDocSortRank(a.name) - getDocSortRank(b.name);
      if (rankDiff !== 0) return rankDiff;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
  }, [task.files, task.id]);

  const dedupedArtifacts = useMemo(() => {
    const rootDocPathKeys = new Set(rootDocFiles.map((file) => normalizePathKey(file.path)));
    return (task.artifacts ?? []).filter(
      (artifact) => !rootDocPathKeys.has(normalizePathKey(artifact.path)),
    );
  }, [rootDocFiles, task.artifacts]);

  return (
    <section data-testid="drawer-docs-repos-section" className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          代码目录与项目文档
        </h4>
        {availableRepos.length > 0 && !readOnly && (
          <button
            type="button"
            data-testid="drawer-edit-repos-toggle"
            onClick={onToggleEditRepos}
            className="text-[11px] text-muted-foreground hover:text-primary"
          >
            {editingRepos ? '完成' : '管理仓库'}
          </button>
        )}
      </div>

      {editingRepos && availableRepos.length > 0 && (
        <div
          data-testid="drawer-edit-repos-panel"
          className="flex flex-wrap gap-1.5 rounded border border-primary/35 bg-background/70 p-2"
        >
          {availableRepos.map((repo) => {
            const selected = task.repos.includes(repo.name);
            return (
              <button
                key={repo.name}
                type="button"
                disabled={savingRepos}
                aria-pressed={selected}
                data-testid={`drawer-repo-option-${repo.name}`}
                onClick={() => onToggleLinkedRepo(repo.name)}
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] transition-colors disabled:opacity-50 ${
                  selected
                    ? 'border-primary bg-primary/15 font-medium text-primary'
                    : 'border-border/70 bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground'
                }`}
              >
                <FolderGit2 className="h-3 w-3 shrink-0" />
                <span>{repo.name}</span>
              </button>
            );
          })}
        </div>
      )}

      {task.repos.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {task.repos.map((repo) => {
            const repoPath = resolveRepoPath(repo, availableRepos, workbenchRoot);
            const isActive = Boolean(
              activeRepoDrawer
              && repoPath
              && normalizePathKey(activeRepoDrawer.path) === normalizePathKey(repoPath),
            );
            const git = repoGitSummaries[repo.toLowerCase()];
            return (
              <button
                key={repo}
                type="button"
                title={repoPath || repo}
                onClick={() => onToggleRepoByName(repo)}
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                  isActive
                    ? 'border-primary bg-primary/15 text-primary'
                    : 'border-border/70 bg-background/70 text-muted-foreground hover:border-primary/50 hover:text-foreground'
                }`}
              >
                <FolderGit2 className="h-3 w-3 shrink-0" />
                <span>{getRepoDisplayLabel(repo)}</span>
                {git && git.total > 0 && (
                  <span className="rounded bg-amber-500/15 px-1 text-[10px] font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                    {git.total}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      <div data-testid="drawer-root-docs-bar" className="flex flex-wrap gap-1.5">
        {rootDocFiles.map((file) => (
          <button
            key={file.path}
            type="button"
            data-testid={`drawer-task-file-${file.name}`}
            title={file.relativePath || file.name}
            onClick={() => workspaceActions.openTaskFile(file.path, taskNodeId)}
            className="inline-flex max-w-full items-center gap-1 rounded border border-border/70 bg-background/70 px-2 py-1 font-mono text-[11px] text-foreground/85 transition-colors hover:border-primary/50 hover:text-primary"
          >
            <FileText className="h-3 w-3 shrink-0 text-primary/80" />
            <span className="max-w-[200px] truncate">{file.name}</span>
          </button>
        ))}
        <button
          type="button"
          title={task.taskDir}
          onClick={() => onToggleRepoDrawer({ name: `tasks/${task.id}`, path: task.taskDir })}
          className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/70 px-2 py-1 font-mono text-[11px] text-foreground/85 transition-colors hover:border-primary/50 hover:text-primary"
        >
          <PixelFolderIcon className="h-3 w-3" />
          {isTopLevelProject ? '项目目录' : '任务目录'}
        </button>
      </div>

      {dedupedArtifacts.length > 0 && (
        <div data-testid="drawer-artifacts-bar" className="flex flex-wrap gap-1.5 pt-1">
          {dedupedArtifacts.map((artifact) => (
            <button
              key={artifact.id}
              type="button"
              title={artifact.path}
              onClick={() => workspaceActions.openTaskFile(artifact.path, taskNodeId)}
              className="inline-flex max-w-full items-center gap-1 rounded border border-border/60 bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground hover:border-primary/50 hover:text-primary"
            >
              <FileText className="h-3 w-3 shrink-0" />
              <span className="max-w-[200px] truncate">{getArtifactName(artifact)}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

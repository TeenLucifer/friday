import { useMemo } from 'react';
import { AlertTriangle, FileText, FolderGit2, FolderPlus, X } from 'lucide-react';

import type {
  RepoGitSummary,
  TaskDirectoryTarget,
  TaskWorkspaceActions,
} from '@/modules/tasks/context/TasksContext';
import {
  resolveTaskFolders,
  type ExtendedWorkbenchTask,
} from '@/modules/tasks/utils/taskBoardApi';
import { normalizePathKey } from '@/shared/nodeRouting';
import type { WorkbenchRepoInfo } from '@/shared/types';
import { PixelFolderIcon } from '@/shared/ui';

function getArtifactName(artifact: { path: string; label?: string }): string {
  const label = artifact.label?.trim();
  if (label) return label;
  return artifact.path.replace(/\\/g, '/').split('/').pop() || artifact.path;
}

export type TaskArtifactsSectionProps = {
  task: ExtendedWorkbenchTask;
  rootDocFiles: ExtendedWorkbenchTask['files'];
  taskNodeId: string;
  isTopLevelProject: boolean;
  availableRepos: WorkbenchRepoInfo[];
  workbenchRoot: string;
  repoGitSummaries: Record<string, RepoGitSummary>;
  editingRepos: boolean;
  savingRepos: boolean;
  readOnly?: boolean;
  workspaceActions: TaskWorkspaceActions;
  onToggleEditRepos: () => void;
  onToggleLinkedRepo: (repoName: string) => void;
  onOpenAddFolder?: () => void;
  onRemoveFolder?: (repoValue: string) => void;
  onOpenRepoByName: (repoName: string) => void;
  onOpenDirectory: (target: TaskDirectoryTarget) => void;
};

/** Linked project folders / legacy repositories, standard project docs, and artifact chips inside TaskDetailDrawer. */
export function TaskArtifactsSection({
  task,
  rootDocFiles,
  taskNodeId,
  isTopLevelProject,
  availableRepos,
  workbenchRoot,
  repoGitSummaries,
  editingRepos,
  savingRepos,
  readOnly = false,
  workspaceActions,
  onToggleEditRepos,
  onToggleLinkedRepo,
  onOpenAddFolder,
  onRemoveFolder,
  onOpenRepoByName,
  onOpenDirectory,
}: TaskArtifactsSectionProps) {
  const dedupedArtifacts = useMemo(() => {
    const rootDocPathKeys = new Set(rootDocFiles.map((file) => normalizePathKey(file.path)));
    return (task.artifacts ?? []).filter(
      (artifact) => !rootDocPathKeys.has(normalizePathKey(artifact.path)),
    );
  }, [rootDocFiles, task.artifacts]);

  const resolvedFolders = useMemo(
    () => resolveTaskFolders(task, availableRepos, workbenchRoot),
    [availableRepos, task, workbenchRoot],
  );

  const canManageFolders = !readOnly && (availableRepos.length > 0 || resolvedFolders.length > 0);

  return (
    <section data-testid="drawer-docs-repos-section" className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-[11px] font-semibold text-muted-foreground">
          文件夹与文档
        </h4>
        {!readOnly && (
          <div className="flex items-center gap-2.5">
            {onOpenAddFolder && (
              <button
                type="button"
                disabled={savingRepos}
                data-testid="drawer-add-folder-btn"
                onClick={onOpenAddFolder}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-primary transition-opacity hover:opacity-80 disabled:opacity-45"
              >
                <FolderPlus className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>添加文件夹</span>
              </button>
            )}
            {canManageFolders && (
              <button
                type="button"
                data-testid="drawer-edit-repos-toggle"
                onClick={onToggleEditRepos}
                className="text-[11px] text-muted-foreground hover:text-primary"
              >
                {editingRepos ? '完成' : '管理'}
              </button>
            )}
          </div>
        )}
      </div>

      {editingRepos && (
        <div
          data-testid="drawer-edit-repos-panel"
          className="friday-gba-card space-y-2.5 p-2.5"
        >
          {resolvedFolders.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-1.5">
                {resolvedFolders.map((folder, index) => (
                  <span
                    key={`${folder.repoValue}-${index}`}
                    data-testid={`drawer-manage-folder-${index}`}
                    title={folder.path}
                    className="inline-flex max-w-full items-center gap-1 rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-2 py-1 font-mono text-[11px] text-foreground"
                  >
                    <FolderGit2 className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="max-w-[180px] truncate">{folder.name}</span>
                    {!folder.exists && (
                      <span className="shrink-0 rounded-sm bg-[var(--gba-warm)] px-1 text-[10px] text-[var(--gba-gold-text)]">
                        目录不存在
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={savingRepos}
                      data-testid={`drawer-remove-folder-${index}`}
                      aria-label={`移除文件夹 ${folder.name}`}
                      title="仅解除与本项目的关联，不删除原文件"
                      onClick={() => {
                        if (onRemoveFolder) {
                          onRemoveFolder(folder.repoValue);
                        } else {
                          onToggleLinkedRepo(folder.repoValue);
                        }
                      }}
                      className="ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive disabled:opacity-45"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
              <p
                data-testid="drawer-remove-folder-note"
                className="text-[11px] text-muted-foreground"
              >
                移除仅解除与本项目的关联，不会删除磁盘上的任何原文件。
              </p>
            </div>
          )}

          {availableRepos.length > 0 && (
            <div className="space-y-1">
              <span className="block text-[10.5px] text-muted-foreground">工作台快速勾选</span>
              <div className="flex flex-wrap gap-1.5">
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
                      className={`inline-flex items-center rounded-sm border px-2 py-1 font-mono text-[11px] transition-colors disabled:opacity-50 ${
                        selected
                          ? 'border-primary bg-primary/15 font-medium text-primary'
                          : 'border-transparent bg-[var(--surface-sidebar)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                      }`}
                    >
                      <span>{repo.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {onOpenAddFolder && (
            <div>
              <button
                type="button"
                disabled={savingRepos}
                data-testid="drawer-edit-add-folder-btn"
                onClick={onOpenAddFolder}
                className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11px] font-medium disabled:opacity-45"
              >
                <FolderPlus className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>添加本地文件夹…</span>
              </button>
            </div>
          )}
        </div>
      )}

      {!editingRepos && resolvedFolders.length > 0 && (
        <div data-testid="drawer-linked-folders-list" className="flex flex-wrap gap-1.5">
          {resolvedFolders.map((folder, index) => {
            const git =
              repoGitSummaries[folder.repoValue.toLowerCase()]
              ?? repoGitSummaries[folder.path.toLowerCase()]
              ?? repoGitSummaries[folder.name.toLowerCase()];
            return (
              <button
                key={`${folder.repoValue}-${index}`}
                type="button"
                disabled={readOnly}
                data-testid={`drawer-folder-chip-${index}`}
                title={readOnly ? '节点离线，暂不支持打开远端目录' : folder.path}
                onClick={() => onOpenRepoByName(folder.repoValue)}
                className="inline-flex max-w-full items-center gap-1 rounded-lg bg-[var(--surface-bubble)] px-2.5 py-1 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-50"
              >
                <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="max-w-[200px] truncate">{folder.name}</span>
                {!folder.exists && (
                  <span
                    title={`目录不存在：${folder.path}`}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--gba-warm)] px-1 text-[10px] font-medium text-[var(--gba-gold-text)]"
                  >
                    <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>缺失</span>
                  </span>
                )}
                {git && git.total > 0 && (
                  <span className="rounded bg-[var(--gba-warm)] px-1 text-[10px] font-semibold tabular-nums text-[var(--gba-gold-text)]">
                    {git.total}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {!editingRepos && resolvedFolders.length === 0 && !readOnly && (
        <p className="text-[11px] text-muted-foreground/80">
          暂未关联文件夹，点击「添加文件夹」可随时挂载任意目录（不向目录写入模板文件）。
        </p>
      )}

      <div data-testid="drawer-root-docs-bar" className="flex flex-wrap gap-1.5">
        {rootDocFiles.map((file) => (
          <button
            key={file.path}
            type="button"
            data-testid={`drawer-task-file-${file.name}`}
            disabled={readOnly}
            title={readOnly ? '节点离线，暂不支持打开远端文件' : file.relativePath || file.name}
            onClick={() => workspaceActions.openTaskFile(file.path, taskNodeId)}
            className="inline-flex max-w-full items-center gap-1 rounded-lg bg-[var(--surface-bubble)] px-2.5 py-1 font-mono text-[11px] text-foreground/85 transition-colors hover:bg-[var(--surface-hover)] hover:text-primary"
          >
            <FileText className="h-3 w-3 shrink-0 text-primary/80" />
            <span className="max-w-[200px] truncate">{file.name}</span>
          </button>
        ))}
        <button
          type="button"
          disabled={readOnly || !task.taskDir}
          title={task.taskDir}
          onClick={() => onOpenDirectory({ name: `tasks/${task.id}`, path: task.taskDir, nodeId: taskNodeId })}
          className="inline-flex items-center gap-1 rounded-lg bg-[var(--surface-bubble)] px-2.5 py-1 font-mono text-[11px] text-foreground/85 transition-colors hover:bg-[var(--surface-hover)] hover:text-primary"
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
              className="inline-flex max-w-full items-center gap-1 rounded-lg bg-[var(--surface-bubble)] px-2.5 py-1 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-primary"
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

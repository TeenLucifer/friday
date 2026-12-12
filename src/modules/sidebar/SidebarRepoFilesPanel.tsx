import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { FolderGit2, GitBranch, Loader2, RefreshCw, X } from 'lucide-react';

import { usePaletteOps } from '@/modules/command-palette';
import { isNodeOnline, useNodes } from '@/modules/nodes';
import SidebarFileIcon from '@/modules/sidebar/SidebarFileIcon';
import SidebarProjectItem from '@/modules/sidebar/SidebarProjectItem';
import SidebarProjectTree from '@/modules/sidebar/SidebarProjectTree';
import { useTasks, type TaskRepoDrawerTarget } from '@/modules/tasks';
import { api, fetchDeduplicatedGitStatus } from '@/shared/api';
import { isRemoteNode, normalizePathKey, normalizePeerId } from '@/shared/nodeRouting';
import type { GitStatusResponse, Project, WorkspaceGitStatus } from '@/shared/types';

type SidebarRepoFilesPanelProps = {
  target: TaskRepoDrawerTarget;
  projects: Project[];
  workbenchProjectId: string | null;
  directoryRefreshVersion: number;
  width: number;
  onWidthChange?: (width: number, persist?: boolean) => void;
  onClose: () => void;
  embedded?: boolean;
  t: TFunction;
};

type RepoDrawerTab = 'files' | 'changes';

type ChangedFileKind = 'modified' | 'added' | 'untracked' | 'deleted';

type ChangedFileEntry = {
  relativePath: string;
  fileName: string;
  dirName: string;
  kind: ChangedFileKind;
};

const KIND_ORDER: Record<ChangedFileKind, number> = {
  modified: 0,
  added: 1,
  untracked: 2,
  deleted: 3,
};

const KIND_BADGE: Record<ChangedFileKind, { letter: string; className: string; title: string }> = {
  modified: { letter: 'M', className: 'text-amber-500', title: '已修改' },
  added: { letter: 'A', className: 'text-emerald-500', title: '已暂存新增' },
  untracked: { letter: 'U', className: 'text-emerald-500', title: '未跟踪新增' },
  deleted: { letter: 'D', className: 'text-red-500', title: '已删除' },
};

function joinRepoFilePath(rootPath: string, relativePath: string): string {
  const cleanRoot = rootPath.replace(/[\\/]+$/, '');
  const cleanRel = relativePath.replace(/^[\\/]+/, '');
  return `${cleanRoot}/${cleanRel}`;
}

function splitRelativePath(relativePath: string): { fileName: string; dirName: string } {
  const normalized = relativePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const slash = normalized.lastIndexOf('/');
  if (slash === -1) return { fileName: normalized, dirName: '' };
  return {
    fileName: normalized.slice(slash + 1),
    dirName: normalized.slice(0, slash),
  };
}

/** On-demand single-repository file tree and Git change-scope drawer opened from a task repo pill. */
export default function SidebarRepoFilesPanel({
  target,
  projects,
  workbenchProjectId,
  directoryRefreshVersion,
  width,
  onWidthChange,
  onClose,
  embedded = false,
  t,
}: SidebarRepoFilesPanelProps) {
  const palette = usePaletteOps();
  const nodesContext = useNodes();
  const { selfPeerId, getNodeLabel } = nodesContext;
  const { getNodeSnapshot, workbenchRoot, workspaceActions } = useTasks();
  const targetNodeId = normalizePeerId(target.nodeId, selfPeerId);
  const isRemoteTarget = isRemoteNode(targetNodeId, selfPeerId);
  const remoteSnapshot = isRemoteTarget ? getNodeSnapshot?.(targetNodeId) : undefined;
  const isTargetNodeOnline = useMemo(() => {
    if (!isRemoteTarget) return true;
    const nodesList = Array.isArray(nodesContext.nodes) ? nodesContext.nodes : [];
    const matched = nodesList.find((item) => normalizePeerId(item.id, selfPeerId) === targetNodeId);
    if (matched) {
      return isNodeOnline(matched);
    }
    if (Array.isArray(nodesContext.onlineNodes) && nodesList.length > 0) {
      return nodesContext.onlineNodes.some((item) => normalizePeerId(item.id, selfPeerId) === targetNodeId);
    }
    if (remoteSnapshot?.isOffline) return false;
    return true;
  }, [isRemoteTarget, nodesContext.nodes, nodesContext.onlineNodes, remoteSnapshot?.isOffline, selfPeerId, targetNodeId]);
  const isTargetNodeKnownOffline =
    isRemoteTarget
    && !nodesContext.isLoading
    && !isTargetNodeOnline;

  useEffect(() => {
    if (!isTargetNodeKnownOffline) return;
    onClose();
  }, [isTargetNodeKnownOffline, onClose]);
  const drag = useRef<{ x: number; width: number } | null>(null);
  useEffect(() => {
    if (embedded && drag.current) {
      drag.current = null;
      document.body.style.userSelect = '';
    }
  }, [embedded]);
  useEffect(
    () => () => {
      if (drag.current) {
        drag.current = null;
        document.body.style.userSelect = '';
      }
    },
    [],
  );
  // Switches between full repository file tree and Git changed-files list.
  const [activeTab, setActiveTab] = useState<RepoDrawerTab>('files');
  // Stores live Git status keyed by target path so switching repos never flashes stale decorations.
  const [gitState, setGitState] = useState<{ path: string; status: GitStatusResponse; observedAt: number } | null>(null);
  // Stores local and remote Git branches keyed by target path for the branch switcher dropdown.
  const [branchesState, setBranchesState] = useState<{ path: string; local: string[]; remote: string[] } | null>(null);
  // Tracks in-flight `git checkout` execution to disable duplicate branch switches.
  const [isSwitchingBranch, setIsSwitchingBranch] = useState(false);
  // Displays actionable Git checkout errors (e.g. dirty working tree conflicts) keyed by target path.
  const [branchError, setBranchError] = useState<{ path: string; message: string } | null>(null);
  // Bumps manual refresh of the repository's Git status summary and branch list.
  const [gitRefreshTick, setGitRefreshTick] = useState(0);
  // Bumps after checkout so SidebarProjectTree re-reads disk contents for the new branch.
  const [treeRefreshVersion, setTreeRefreshVersion] = useState(0);

  const { targetProject, uploadRootPath } = useMemo<{ targetProject: Project; uploadRootPath: string }>(() => {
    if (isRemoteTarget) {
      return {
        targetProject: {
          projectId: remoteSnapshot?.workbenchProjectId ?? workbenchProjectId ?? `repo:${target.name}`,
          path: target.path,
          fullPath: target.path,
          displayName: target.name,
        },
        uploadRootPath: remoteSnapshot?.workbenchRoot ?? '',
      };
    }

    const targetKey = normalizePathKey(target.path);
    const exact = projects.find(
      (project) => normalizePathKey(project.fullPath || project.path || '') === targetKey,
    );
    if (exact) {
      return {
        targetProject: exact,
        uploadRootPath: exact.fullPath || exact.path || '',
      };
    }

    // Fallback to the closest ancestor project (e.g. D:/workbench) so file reads/saves stay authorized.
    const ancestor = projects
      .filter((project) => {
        const key = normalizePathKey(project.fullPath || project.path || '');
        return key && targetKey.startsWith(`${key}/`);
      })
      .sort((a, b) => (b.fullPath || b.path || '').length - (a.fullPath || a.path || '').length)[0];

    return {
      targetProject: {
        projectId: ancestor?.projectId ?? workbenchProjectId ?? `repo:${target.name}`,
        path: target.path,
        fullPath: target.path,
        displayName: target.name,
      },
      uploadRootPath: ancestor?.fullPath || ancestor?.path || workbenchRoot || '',
    };
  }, [
    isRemoteTarget,
    projects,
    remoteSnapshot?.workbenchProjectId,
    remoteSnapshot?.workbenchRoot,
    target.name,
    target.path,
    workbenchProjectId,
    workbenchRoot,
  ]);

  const singleProjectList = useMemo(() => [targetProject], [targetProject]);

  // Pass explicit path when targetProject uses an ancestor projectId (e.g. D:/workbench) or a remote node.
  const statusRequestPath = useMemo(() => {
    const normalizedPath = target.path.startsWith('\\\\') ? target.path : target.path.replace(/\\/g, '/');
    if (isRemoteTarget) return normalizedPath;
    const matchedExact = projects.some(
      (project) => project.projectId === targetProject.projectId
        && normalizePathKey(project.fullPath || project.path || '') === normalizePathKey(target.path),
    );
    return matchedExact ? undefined : normalizedPath;
  }, [isRemoteTarget, projects, target.path, targetProject.projectId]);

  useEffect(() => {
    if (isRemoteTarget && !isTargetNodeOnline) {
      setGitState(null);
      return;
    }
    let disposed = false;
    let lastFocusFetchAt = 0;
    const FOCUS_COOLDOWN_MS = 3_000;
    const fetchStatus = async (maxAgeMs = 2_500) => {
      try {
        const data = await fetchDeduplicatedGitStatus(
          targetProject.projectId,
          statusRequestPath,
          targetNodeId,
          { maxAgeMs, statusFetcher: api.git.status },
        );
        if (disposed) return;
        if (!data || data.error || data.notGitRepository) {
          setGitState(null);
          return;
        }
        setGitState({ path: target.path, status: data, observedAt: Date.now() });
      } catch {
        if (!disposed) setGitState(null);
      }
    };

    void fetchStatus(gitRefreshTick > 0 ? 0 : 2_500);
    const timer = window.setInterval(() => {
      if (!document.hidden) void fetchStatus();
    }, 15_000);
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusFetchAt < FOCUS_COOLDOWN_MS) return;
      lastFocusFetchAt = now;
      void fetchStatus();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [
    directoryRefreshVersion,
    gitRefreshTick,
    isRemoteTarget,
    isTargetNodeOnline,
    statusRequestPath,
    target.path,
    targetNodeId,
    targetProject.projectId,
  ]);

  const activeGitState = gitState && normalizePathKey(gitState.path) === normalizePathKey(target.path) ? gitState : null;
  const gitStatus = activeGitState?.status ?? null;
  const activeBranches = branchesState && normalizePathKey(branchesState.path) === normalizePathKey(target.path)
    ? branchesState
    : null;
  const activeBranchError = branchError && normalizePathKey(branchError.path) === normalizePathKey(target.path)
    ? branchError.message
    : null;

  const hasGitRepo = Boolean(gitStatus);

  useEffect(() => {
    if (!hasGitRepo || (isRemoteTarget && !isTargetNodeOnline)) return;
    let disposed = false;
    const fetchBranches = async () => {
      try {
        const response = await api.git.branches(targetProject.projectId, {}, statusRequestPath, targetNodeId);
        if (!response.ok) return;
        const data = await response.json() as {
          localBranches?: string[];
          remoteBranches?: string[];
          branches?: string[];
          error?: string;
        };
        if (disposed || data.error) return;
        const local = Array.isArray(data.localBranches)
          ? data.localBranches
          : Array.isArray(data.branches) ? data.branches : [];
        const remote = Array.isArray(data.remoteBranches) ? data.remoteBranches : [];
        setBranchesState({ path: target.path, local, remote });
      } catch {
        // Keep current branch display if listing branches fails transiently.
      }
    };
    void fetchBranches();
    return () => {
      disposed = true;
    };
  }, [directoryRefreshVersion, gitRefreshTick, hasGitRepo, statusRequestPath, target.path, targetNodeId, targetProject.projectId]);

  const externalGitSnapshots = useMemo<WorkspaceGitStatus[]>(() => {
    if (!activeGitState) return [];
    return [{
      projectId: targetProject.projectId,
      projectPath: target.path,
      repositoryRoot: activeGitState.status.repositoryRoot || target.path,
      status: activeGitState.status,
      observedAt: activeGitState.observedAt,
    }];
  }, [activeGitState, target.path, targetProject.projectId]);

  const handleFilesystemChange = useCallback(() => {
    setGitRefreshTick((tick) => tick + 1);
  }, []);

  const gitSummary = useMemo(() => {
    if (!gitStatus) return null;
    const deletedSet = new Set(gitStatus.deleted ?? []);
    const addedSet = new Set(gitStatus.added ?? []);
    const untrackedSet = new Set((gitStatus.untracked ?? []).filter((f) => !addedSet.has(f)));
    const modifiedSet = new Set(
      (gitStatus.modified ?? []).filter((f) => !deletedSet.has(f) && !addedSet.has(f) && !untrackedSet.has(f)),
    );

    const entries: ChangedFileEntry[] = [];
    for (const rel of modifiedSet) {
      entries.push({ relativePath: rel, ...splitRelativePath(rel), kind: 'modified' });
    }
    for (const rel of addedSet) {
      entries.push({ relativePath: rel, ...splitRelativePath(rel), kind: 'added' });
    }
    for (const rel of untrackedSet) {
      entries.push({ relativePath: rel, ...splitRelativePath(rel), kind: 'untracked' });
    }
    for (const rel of deletedSet) {
      entries.push({ relativePath: rel, ...splitRelativePath(rel), kind: 'deleted' });
    }
    entries.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.relativePath.localeCompare(b.relativePath));

    const addedCount = addedSet.size + untrackedSet.size;
    const modifiedCount = modifiedSet.size;
    const deletedCount = deletedSet.size;

    return {
      branch: gitStatus.branch || '',
      rootPath: gitStatus.repositoryRoot || target.path,
      addedCount,
      modifiedCount,
      deletedCount,
      totalCount: addedCount + modifiedCount + deletedCount,
      entries,
    };
  }, [gitStatus, target.path]);

  const effectiveTab: RepoDrawerTab = gitSummary ? activeTab : 'files';

  const resolveFileOwner = useCallback(
    (filePath: string) => {
      const key = normalizePathKey(filePath);
      return projects
        .filter((project) => {
          const pKey = normalizePathKey(project.fullPath || project.path || '');
          return pKey && key.startsWith(`${pKey}/`);
        })
        .sort((a, b) => (b.fullPath || b.path || '').length - (a.fullPath || a.path || '').length)[0]
        ?? targetProject;
    },
    [projects, targetProject],
  );

  const handleOpenFile = useCallback(
    (filePath: string) => {
      if (isRemoteTarget) {
        workspaceActions.openTaskFile(filePath, targetNodeId);
        return;
      }
      palette.openFileInEditor(filePath, undefined, resolveFileOwner(filePath));
    },
    [isRemoteTarget, palette, resolveFileOwner, targetNodeId, workspaceActions],
  );

  const handleSwitchBranch = useCallback(
    async (nextBranch: string) => {
      if (!gitSummary || !nextBranch || nextBranch === gitSummary.branch || isSwitchingBranch) return;
      setIsSwitchingBranch(true);
      setBranchError(null);
      try {
        const response = await api.git.checkout(targetProject.projectId, nextBranch, statusRequestPath, targetNodeId);
        const data = await response.json().catch(() => ({})) as { success?: boolean; error?: string };
        if (!response.ok || data.error) {
          setBranchError({
            path: target.path,
            message: data.error || `切换分支 ${nextBranch} 失败`,
          });
          return;
        }
        setTreeRefreshVersion((version) => version + 1);
        setGitRefreshTick((tick) => tick + 1);
        window.dispatchEvent(new CustomEvent('workbench:git-branch-changed', {
          detail: { rootPath: gitSummary.rootPath, branch: nextBranch },
        }));
      } catch (error) {
        setBranchError({
          path: target.path,
          message: error instanceof Error ? error.message : `切换分支 ${nextBranch} 失败`,
        });
      } finally {
        setIsSwitchingBranch(false);
      }
    },
    [gitSummary, isSwitchingBranch, statusRequestPath, target.path, targetNodeId, targetProject.projectId],
  );

  const handleOpenChangedFile = useCallback(
    async (entry: ChangedFileEntry) => {
      if (entry.kind === 'deleted' || !gitSummary) return;
      const absPath = joinRepoFilePath(gitSummary.rootPath, entry.relativePath);
      const owner = isRemoteTarget ? targetProject : resolveFileOwner(absPath);

      if (entry.kind === 'modified') {
        try {
          const response = await api.git.fileWithDiff(targetProject.projectId, entry.relativePath, statusRequestPath, targetNodeId);
          if (response.ok) {
            const diff = await response.json() as { oldContent?: string; currentContent?: string };
            if (typeof diff.oldContent === 'string' && typeof diff.currentContent === 'string') {
              palette.openFileInEditor(absPath, undefined, owner, {
                old_string: diff.oldContent,
                new_string: diff.currentContent,
              });
              return;
            }
          }
        } catch {
          // Fall back to opening the file directly if diff fetch fails.
        }
      }

      if (isRemoteTarget) {
        workspaceActions.openTaskFile(absPath, targetNodeId);
        return;
      }

      palette.openFileInEditor(absPath, undefined, owner);
    },
    [gitSummary, isRemoteTarget, palette, resolveFileOwner, statusRequestPath, targetNodeId, targetProject, workspaceActions],
  );

  return (
    <aside
      data-repo-files-panel
      aria-label={target.name}
      style={embedded ? undefined : { width }}
      className={embedded
        ? 'flex h-full w-full flex-col bg-[var(--surface-sidebar)]'
        : 'absolute inset-y-0 left-full z-20 flex flex-col border-l border-[var(--surface-hairline)] bg-[var(--surface-sidebar)]'}
    >
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--surface-hairline)] px-3">
        <div className="flex min-w-0 items-center gap-1.5" title={target.path}>
          <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-primary/80" />
          {isRemoteTarget && (
            <span className="shrink-0 rounded-md bg-primary/15 px-1.5 py-0.5 font-mono text-[9px] font-medium text-primary">
              {getNodeLabel(targetNodeId)}
            </span>
          )}
          <span className="truncate font-mono text-xs font-medium text-foreground">{target.name}</span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {gitSummary && (
            <button
              type="button"
              onClick={() => setGitRefreshTick((tick) => tick + 1)}
              title="刷新 Git 状态"
              aria-label="刷新 Git 状态"
              className="flex h-6 w-6 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            title="关闭文件栏"
            aria-label="关闭文件栏"
            className="flex h-6 w-6 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {gitSummary && (
        <div className="shrink-0 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)]">
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]">
            <label className="inline-flex min-w-0 flex-1 items-center gap-1 font-mono text-muted-foreground">
              {isSwitchingBranch ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" />
              ) : (
                <GitBranch className="h-3 w-3 shrink-0" />
              )}
              <select
                aria-label="切换 Git 分支"
                title={gitSummary.branch || 'HEAD'}
                value={gitSummary.branch || ''}
                disabled={isSwitchingBranch}
                onChange={(event) => void handleSwitchBranch(event.target.value)}
                className="min-w-0 max-w-full flex-1 cursor-pointer truncate rounded-md bg-transparent px-1 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-bubble)] focus:outline-none focus:ring-1 focus:ring-primary/50 disabled:cursor-wait disabled:opacity-60"
              >
                {(!activeBranches || (!activeBranches.local.includes(gitSummary.branch) && !activeBranches.remote.includes(gitSummary.branch))) && (
                  <option value={gitSummary.branch || ''} className="bg-background text-foreground">
                    {gitSummary.branch || 'HEAD'}
                  </option>
                )}
                {activeBranches && activeBranches.local.length > 0 && (
                  <optgroup label="本地分支" className="bg-background text-foreground">
                    {activeBranches.local.map((branch) => (
                      <option key={`local:${branch}`} value={branch} className="bg-background text-foreground">
                        {branch}
                      </option>
                    ))}
                  </optgroup>
                )}
                {activeBranches && activeBranches.remote.length > 0 && (
                  <optgroup label="远程分支" className="bg-background text-foreground">
                    {activeBranches.remote.map((branch) => (
                      <option key={`remote:${branch}`} value={branch} className="bg-background text-foreground">
                        origin/{branch}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
            <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
              {gitSummary.totalCount === 0 ? (
                <span className="text-muted-foreground/70">无改动</span>
              ) : (
                <>
                  {gitSummary.addedCount > 0 && (
                    <span title={`新增 ${gitSummary.addedCount} 个文件`} className="font-medium text-emerald-500">
                      +{gitSummary.addedCount}
                    </span>
                  )}
                  {gitSummary.modifiedCount > 0 && (
                    <span title={`修改 ${gitSummary.modifiedCount} 个文件`} className="font-medium text-amber-500">
                      ~{gitSummary.modifiedCount}
                    </span>
                  )}
                  {gitSummary.deletedCount > 0 && (
                    <span title={`删除 ${gitSummary.deletedCount} 个文件`} className="font-medium text-red-500">
                      -{gitSummary.deletedCount}
                    </span>
                  )}
                </>
              )}
            </div>
          </div>

          {activeBranchError && (
            <div
              role="alert"
              className="mx-2 mb-1.5 flex items-start justify-between gap-1.5 rounded border border-red-500/30 bg-red-500/10 px-2 py-1 text-[11px] text-red-600 dark:text-red-400"
            >
              <span className="min-w-0 break-words">{activeBranchError}</span>
              <button
                type="button"
                onClick={() => setBranchError(null)}
                aria-label="关闭分支错误提示"
                className="shrink-0 rounded p-0.5 hover:bg-red-500/20"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}

          <div role="tablist" aria-label="仓库视图" className="grid grid-cols-2 gap-1 px-2 pb-1.5 text-[11px]">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === 'files'}
              onClick={() => setActiveTab('files')}
              className={`rounded-lg py-1 font-medium transition-colors ${
                effectiveTab === 'files'
                  ? 'bg-[var(--surface-active)] text-foreground'
                  : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
            >
              文件
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === 'changes'}
              onClick={() => setActiveTab('changes')}
              className={`rounded-lg py-1 font-medium transition-colors ${
                effectiveTab === 'changes'
                  ? 'bg-[var(--surface-active)] text-foreground'
                  : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
            >
              变更{gitSummary.totalCount > 0 ? ` (${gitSummary.totalCount})` : ''}
            </button>
          </div>
        </div>
      )}

      {effectiveTab === 'changes' && gitSummary ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {gitSummary.entries.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted-foreground">工作区干净</p>
          ) : (
            <div className="space-y-0.5">
              {gitSummary.entries.map((entry) => {
                const badge = KIND_BADGE[entry.kind];
                const isDeleted = entry.kind === 'deleted';
                return (
                  <button
                    key={`${entry.kind}:${entry.relativePath}`}
                    type="button"
                    disabled={isDeleted}
                    onClick={() => void handleOpenChangedFile(entry)}
                    title={`${badge.title} · ${entry.relativePath}`}
                    className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left transition-colors ${
                      isDeleted
                        ? 'cursor-default opacity-65'
                        : 'hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    <SidebarFileIcon name={entry.fileName} />
                    <div className="min-w-0 flex-1">
                      <p className={`truncate text-xs ${isDeleted ? 'text-muted-foreground line-through' : 'text-foreground'}`}>
                        {entry.fileName}
                      </p>
                      {entry.dirName && (
                        <p className="truncate font-mono text-[10px] text-muted-foreground/75">
                          {entry.dirName}
                        </p>
                      )}
                    </div>
                    <span className={`shrink-0 font-mono text-[11px] font-semibold ${badge.className}`}>
                      {badge.letter}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-hidden px-1 py-1">
          <SidebarProjectTree
            key={`${targetNodeId}:${target.path}`}
            projects={singleProjectList}
            sortOrder="name"
            directoryRefreshVersion={directoryRefreshVersion + treeRefreshVersion}
            selectedProject={targetProject}
            revealMatches={false}
            flatSingleRoot
            nodeId={targetNodeId}
            uploadRootPath={uploadRootPath}
            externalGitSnapshots={externalGitSnapshots}
            onFilesystemChange={handleFilesystemChange}
            t={t}
            onOpenFile={handleOpenFile}
            renderProject={(project, toggleDirectory, _directoryExpanded, gitDecoration) => (
              <SidebarProjectItem
                project={project}
                onToggleDirectory={toggleDirectory}
                gitDecoration={gitDecoration}
              />
            )}
          />
        </div>
      )}

      {!embedded && (
        <div
          role="separator"
          aria-label="调整文件栏宽度"
          aria-orientation="vertical"
          tabIndex={0}
          aria-valuenow={width}
          aria-valuemin={220}
          aria-valuemax={640}
          className="absolute inset-y-0 -right-0.5 z-30 w-1 cursor-col-resize touch-none hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none"
          onPointerDown={(event) => {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { x: event.clientX, width };
            document.body.style.userSelect = 'none';
          }}
          onPointerMove={(event) => {
            if (drag.current) onWidthChange?.(drag.current.width + event.clientX - drag.current.x, false);
          }}
          onPointerUp={(event) => {
            if (!drag.current) return;
            onWidthChange?.(drag.current.width + event.clientX - drag.current.x);
            drag.current = null;
            document.body.style.userSelect = '';
            event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onPointerCancel={() => {
            drag.current = null;
            document.body.style.userSelect = '';
            onWidthChange?.(width);
          }}
          onDoubleClick={() => onWidthChange?.(288)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault();
              onWidthChange?.(width + (event.key === 'ArrowRight' ? 16 : -16));
            }
          }}
        />
      )}
    </aside>
  );
}

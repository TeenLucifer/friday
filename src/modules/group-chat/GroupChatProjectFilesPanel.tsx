import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerUpLeft,
  File,
  FileCode2,
  FileJson,
  FilePlus2,
  FileText,
  Folder,
  GitBranch,
  Image as ImageIcon,
  Loader2,
  Search,
  X,
} from 'lucide-react';

import { useTasksSafe } from '@/modules/group-chat/chatContextMenuHelpers';
import { getRepoDisplayLabel, resolveRepoPath } from '@/modules/tasks';
import { api, fetchDeduplicatedGitStatus } from '@/shared/api';
import { buildGitDecorations } from '@/shared/gitDecorations';
import { isLocalNode, normalizePathKey, normalizePeerId } from '@/shared/nodeRouting';
import type { FileGitDecoration, GitStatusResponse, WorkbenchRepoInfo, WorkbenchTask } from '@/shared/types';

export type ProjectFilesRootItem = {
  id: string;
  kind: 'project-dir' | 'repo';
  label: string;
  path: string;
  nodeId: string;
  repoName?: string;
};

type FileSortMode = 'recent' | 'name';
type GitScopeMode = 'all' | 'changes';
type ChangedFileKind = 'modified' | 'added' | 'untracked' | 'deleted';

type DirectoryEntry = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  modified?: string | null;
  isGitRepository?: boolean;
};

type ChangedFileEntry = {
  relativePath: string;
  fileName: string;
  dirName: string;
  kind: ChangedFileKind;
};

export type GroupChatProjectFilesPanelProps = {
  projectTaskId: string;
  projectNodeId: string;
  selectedRootPath?: string | null;
  onSelectedRootPathChange?: (path: string | null) => void;
  refreshVersion?: number;
  isReadOnly?: boolean;
  isNodeOffline?: boolean;
  onInsertFileReference?: (filePath: string) => void;
  onOpenTaskFile?: (filePath: string, nodeId: string) => void;
  /** Optional standalone directory root (e.g. DM personal dir or agent workspace dir). */
  adHocRoot?: ProjectFilesRootItem | null;
};

const EMPTY_TASKS: WorkbenchTask[] = [];
const EMPTY_REPOS: WorkbenchRepoInfo[] = [];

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

const GIT_DECORATION_STYLES: Record<
  FileGitDecoration['status'],
  { textClass: string; badgeClass: string; label: string }
> = {
  M: {
    textClass: 'text-amber-700 dark:text-amber-300',
    badgeClass: 'text-amber-600 dark:text-amber-400',
    label: '已修改',
  },
  A: {
    textClass: 'text-emerald-700 dark:text-emerald-400',
    badgeClass: 'text-emerald-600 dark:text-emerald-400',
    label: '已暂存新增',
  },
  U: {
    textClass: 'text-emerald-700 dark:text-emerald-400',
    badgeClass: 'text-emerald-600 dark:text-emerald-400',
    label: '未跟踪新增',
  },
  D: {
    textClass: 'text-red-600 dark:text-red-400',
    badgeClass: 'text-red-500 dark:text-red-400',
    label: '包含已删除文件',
  },
};

function ProjectFileIcon({ name }: { name: string }) {
  const lower = name.toLowerCase();
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)$/.test(lower)) {
    return <ImageIcon className="h-3.5 w-3.5 shrink-0 text-emerald-500/80" />;
  }
  if (/\.(?:json|ya?ml|toml|lock)$/.test(lower)) {
    return <FileJson className="h-3.5 w-3.5 shrink-0 text-amber-500/80" />;
  }
  if (/\.(?:md|mdx|txt|log|csv|pdf)$/.test(lower)) {
    return <FileText className="h-3.5 w-3.5 shrink-0 text-sky-500/80" />;
  }
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|hpp|sh|zsh|bash|css|scss|html|sql)$/.test(lower)) {
    return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-violet-500/80" />;
  }
  return <File className="h-3.5 w-3.5 shrink-0 text-muted-foreground/80" />;
}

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

function parseModifiedMs(modified?: string | null): number | null {
  if (!modified) return null;
  const ms = Date.parse(modified);
  return Number.isFinite(ms) ? ms : null;
}

/** Formats an ISO timestamp into compact muted labels (`刚刚` / `22m` / `3h` / `昨天` / `3d` / `MM-DD`). */
export function formatCompactRelativeTime(isoString?: string | null, nowMs = Date.now()): string | null {
  const targetMs = parseModifiedMs(isoString);
  if (targetMs === null) return null;
  const diffMs = Math.max(0, nowMs - targetMs);
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return '刚刚';
  if (diffMins < 60) return `${diffMins}m`;

  const nowDate = new Date(nowMs);
  const targetDate = new Date(targetMs);
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const startOfTarget = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate()).getTime();
  const calendarDayDiff = Math.round((startOfToday - startOfTarget) / 86_400_000);

  if (calendarDayDiff === 0) {
    const diffHours = Math.max(1, Math.floor(diffMs / 3_600_000));
    return `${diffHours}h`;
  }
  if (calendarDayDiff === 1) {
    return '昨天';
  }
  if (calendarDayDiff > 1 && calendarDayDiff < 7) {
    return `${calendarDayDiff}d`;
  }

  const month = String(targetDate.getMonth() + 1).padStart(2, '0');
  const day = String(targetDate.getDate()).padStart(2, '0');
  return `${month}-${day}`;
}

function sortDirectoryEntries(
  entries: readonly DirectoryEntry[],
  sortMode: FileSortMode,
): DirectoryEntry[] {
  const copy = [...entries];
  if (sortMode === 'recent') {
    copy.sort((a, b) => {
      const aMs = parseModifiedMs(a.modified);
      const bMs = parseModifiedMs(b.modified);
      if (aMs !== null && bMs !== null && aMs !== bMs) {
        return bMs - aMs;
      }
      if (aMs !== null && bMs === null) return -1;
      if (aMs === null && bMs !== null) return 1;
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    return copy;
  }

  copy.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    const aHidden = a.name.startsWith('.');
    const bHidden = b.name.startsWith('.');
    if (aHidden !== bHidden) return aHidden ? 1 : -1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  return copy;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below.
  }
  try {
    if (typeof document === 'undefined') return false;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Minimalist right-drawer Files panel for project groups & ad-hoc agent workspace directories ("砍层级、去框框、只留必要项"):
 * - Frameless root switcher (`项目目录 ▾` only when >1 root, plain text when single root, no nested `tasks/<id>` header)
 * - Frameless light search + pure-text `最近 / 名称` sort toggle (`项目目录` defaults to `最近`)
 * - Single frameless Git strip (`⎇ branch ▾ · 全部 / 变更(N)`) shown ONLY for Git repositories
 * - Borderless file rows with compact relative time (directly from `browseFilesystem` `modified`) and 2 hover-only frameless icons
 */
export const GroupChatProjectFilesPanel = memo(function GroupChatProjectFilesPanel({
  projectTaskId,
  projectNodeId,
  selectedRootPath = null,
  onSelectedRootPathChange,
  refreshVersion = 0,
  isReadOnly = false,
  isNodeOffline = false,
  onInsertFileReference,
  onOpenTaskFile,
  adHocRoot = null,
}: GroupChatProjectFilesPanelProps) {
  const tasksCtx = useTasksSafe();
  const normalizedNodeId = normalizePeerId(projectNodeId);

  const nodeSnapshot = tasksCtx?.getNodeSnapshot?.(normalizedNodeId);
  const canFallbackToActive = !tasksCtx?.getNodeSnapshot
    || normalizedNodeId === normalizePeerId(tasksCtx?.activeNodeId);
  const hasSnapshotData = Boolean(
    nodeSnapshot && (nodeSnapshot.tasks.length > 0 || nodeSnapshot.workbenchRoot),
  );
  const tasks = hasSnapshotData
    ? nodeSnapshot!.tasks
    : (canFallbackToActive ? (tasksCtx?.tasks ?? EMPTY_TASKS) : EMPTY_TASKS);
  const availableRepos = hasSnapshotData
    ? nodeSnapshot!.availableRepos
    : (canFallbackToActive ? (tasksCtx?.availableRepos ?? EMPTY_REPOS) : EMPTY_REPOS);
  const workbenchRoot = nodeSnapshot?.workbenchRoot
    || (canFallbackToActive ? (tasksCtx?.workbenchRoot ?? '') : '');
  const workbenchProjectId = nodeSnapshot?.workbenchProjectId
    ?? (canFallbackToActive ? (tasksCtx?.workbenchProjectId ?? null) : null);

  const selectedTask = useMemo(() => {
    if (!projectTaskId) return null;
    if (projectTaskId === '_friday' && isLocalNode(normalizedNodeId) && tasksCtx?.localFridayTask) {
      return tasksCtx.localFridayTask;
    }
    return tasks.find((task) => task.id === projectTaskId) ?? null;
  }, [normalizedNodeId, projectTaskId, tasks, tasksCtx?.localFridayTask]);

  const parentTask = useMemo(() => {
    if (!selectedTask?.parentId || selectedTask.id === '_friday') return null;
    const candidate = tasks.find((task) => task.id === selectedTask.parentId);
    if (!candidate || candidate.id === selectedTask.id || candidate.id === '_friday' || candidate.parentId) {
      return null;
    }
    return candidate;
  }, [selectedTask, tasks]);

  const roots = useMemo<ProjectFilesRootItem[]>(() => {
    if (adHocRoot) {
      return [adHocRoot];
    }
    const items: ProjectFilesRootItem[] = [];
    const seen = new Set<string>();
    const addRoot = (item: ProjectFilesRootItem) => {
      const key = `${item.nodeId}::${normalizePathKey(item.path)}`;
      if (!item.path || seen.has(key)) return;
      seen.add(key);
      items.push(item);
    };

    if (selectedTask?.taskDir) {
      addRoot({
        id: 'project-dir',
        kind: 'project-dir',
        label: '项目目录',
        path: selectedTask.taskDir,
        nodeId: normalizedNodeId,
      });
    } else if (workbenchRoot && projectTaskId) {
      const cleanWb = workbenchRoot.replace(/[\\/]+$/, '');
      addRoot({
        id: 'project-dir',
        kind: 'project-dir',
        label: '项目目录',
        path: `${cleanWb}/tasks/${projectTaskId}`,
        nodeId: normalizedNodeId,
      });
    }

    const repoNames: string[] = [];
    if (selectedTask) {
      repoNames.push(...selectedTask.repos);
    }
    if (parentTask) {
      repoNames.push(...parentTask.repos);
    }
    for (const repo of repoNames) {
      const resolvedPath = resolveRepoPath(repo, availableRepos, workbenchRoot) || repo;
      addRoot({
        id: `repo:${repo}`,
        kind: 'repo',
        label: getRepoDisplayLabel(repo),
        path: resolvedPath,
        nodeId: normalizedNodeId,
        repoName: repo,
      });
    }

    return items;
  }, [adHocRoot, availableRepos, normalizedNodeId, parentTask, projectTaskId, selectedTask, workbenchRoot]);

  const [internalRootPath, setInternalRootPath] = useState<string | null>(null);
  const effectiveSelectedPath = adHocRoot ? adHocRoot.path : (selectedRootPath ?? internalRootPath);
  const activeRoot = useMemo<ProjectFilesRootItem | null>(() => {
    if (roots.length === 0) return null;
    if (effectiveSelectedPath) {
      const targetKey = normalizePathKey(effectiveSelectedPath);
      const matched = roots.find((item) => normalizePathKey(item.path) === targetKey);
      if (matched) return matched;
    }
    return roots[0];
  }, [effectiveSelectedPath, roots]);

  const activeRootPath = activeRoot?.path ?? '';
  const activeRootNodeId = activeRoot?.nodeId ?? normalizedNodeId;
  const activeRootLabel = activeRoot?.label ?? projectTaskId;
  // Include nodeId in root key so identical paths on different machines (Mac/Win/Linux) never collide.
  const activeRootKey = activeRootPath ? `${activeRootNodeId}::${normalizePathKey(activeRootPath)}` : '';

  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const rootMenuRef = useRef<HTMLDivElement | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortModeByRoot, setSortModeByRoot] = useState<Record<string, FileSortMode>>({});
  const [gitScope, setGitScope] = useState<GitScopeMode>('all');
  const [isCreatingReadme, setIsCreatingReadme] = useState(false);

  const sortMode: FileSortMode = activeRoot
    ? (sortModeByRoot[activeRootKey] ?? (activeRoot.kind === 'project-dir' ? 'recent' : 'name'))
    : 'recent';

  const handleSelectSortMode = useCallback(
    (nextMode: FileSortMode) => {
      if (!activeRootKey) return;
      setSortModeByRoot((prev) => ({ ...prev, [activeRootKey]: nextMode }));
    },
    [activeRootKey],
  );

  const handleSelectRoot = useCallback(
    (root: ProjectFilesRootItem) => {
      setRootMenuOpen(false);
      setSearchQuery('');
      setGitScope('all');
      if (onSelectedRootPathChange) {
        onSelectedRootPathChange(root.path);
      } else {
        setInternalRootPath(root.path);
      }
    },
    [onSelectedRootPathChange],
  );

  useEffect(() => {
    setRootMenuOpen(false);
    setGitScope('all');
    setSearchQuery('');
  }, [activeRootKey]);

  useEffect(() => {
    if (!rootMenuOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (rootMenuRef.current && !rootMenuRef.current.contains(event.target as Node)) {
        setRootMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setRootMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [rootMenuOpen]);

  // Directory entries + lazy-expanded subdirectories (strictly scoped by `activeRootKey`)
  const [entriesState, setEntriesState] = useState<{
    rootKey: string;
    entries: DirectoryEntry[];
    isLoading: boolean;
    error: string | null;
  }>({
    rootKey: '',
    entries: [],
    isLoading: false,
    error: null,
  });
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [childrenByDirKey, setChildrenByDirKey] = useState<Record<string, DirectoryEntry[]>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});

  // Git state (only populated when activeRoot is a Git repository)
  const [gitState, setGitState] = useState<{ rootKey: string; status: GitStatusResponse } | null>(null);
  const [branchesState, setBranchesState] = useState<{ rootKey: string; local: string[]; remote: string[] } | null>(null);
  const [isSwitchingBranch, setIsSwitchingBranch] = useState(false);
  const [branchError, setBranchError] = useState<{ rootKey: string; message: string } | null>(null);
  const [localRefreshTick, setLocalRefreshTick] = useState(0);

  // Copy feedback keyed by file path
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const effectiveRefreshVersion = refreshVersion + localRefreshTick;
  const activeRootKeyRef = useRef(activeRootKey);
  const effectiveRefreshVersionRef = useRef(effectiveRefreshVersion);
  activeRootKeyRef.current = activeRootKey;
  effectiveRefreshVersionRef.current = effectiveRefreshVersion;

  // Reset per-root expansion state when root changes or explicit refresh fires
  useEffect(() => {
    setExpandedDirs({});
    setChildrenByDirKey({});
    setLoadingDirs({});
  }, [activeRootKey, effectiveRefreshVersion]);

  // Load immediate directory entries via `api.browseFilesystem` (directly consumes server `modified`)
  useEffect(() => {
    if (!activeRootPath || isNodeOffline) {
      setEntriesState((prev) =>
        prev.rootKey === activeRootKey && prev.entries.length === 0 && !prev.isLoading && prev.error === null
          ? prev
          : { rootKey: activeRootKey, entries: [], isLoading: false, error: null },
      );
      return;
    }
    let disposed = false;
    setEntriesState((prev) => ({
      rootKey: activeRootKey,
      entries: prev.rootKey === activeRootKey ? prev.entries : [],
      isLoading: true,
      error: null,
    }));

    const loadRoot = async () => {
      try {
        const response = await api.browseFilesystem(activeRootPath, true, activeRootNodeId);
        const data = (await response.json().catch(() => ({}))) as {
          suggestions?: Array<{
            name?: string;
            path?: string;
            type?: string;
            modified?: string | null;
            isGitRepository?: boolean;
          }>;
          error?: string;
        };
        if (disposed) return;
        if (!response.ok) {
          throw new Error(data.error || '无法读取目录内容');
        }
        const rawList = Array.isArray(data.suggestions) ? data.suggestions : [];
        const parsed: DirectoryEntry[] = rawList
          .filter((item): item is { name: string; path: string; type?: string; modified?: string | null; isGitRepository?: boolean } =>
            Boolean(item && typeof item.name === 'string' && typeof item.path === 'string'),
          )
          .map((item) => ({
            name: item.name,
            path: item.path,
            type: item.type === 'directory' ? 'directory' : 'file',
            modified: typeof item.modified === 'string' ? item.modified : null,
            isGitRepository: Boolean(item.isGitRepository),
          }));

        setEntriesState({
          rootKey: activeRootKey,
          entries: parsed,
          isLoading: false,
          error: null,
        });
      } catch (err) {
        if (disposed) return;
        setEntriesState({
          rootKey: activeRootKey,
          entries: [],
          isLoading: false,
          error: err instanceof Error ? err.message : '读取目录失败',
        });
      }
    };

    void loadRoot();
    return () => {
      disposed = true;
    };
  }, [activeRootKey, activeRootNodeId, activeRootPath, effectiveRefreshVersion, isNodeOffline]);

  // Fetch Git status for the active root (renders Git strip ONLY when root is a Git repo)
  const gitProjectId = workbenchProjectId || `repo:${activeRootLabel}`;
  const gitStatusPath = activeRootPath
    ? (activeRootPath.startsWith('\\\\') ? activeRootPath : activeRootPath.replace(/\\/g, '/'))
    : undefined;

  useEffect(() => {
    if (!activeRootPath || isNodeOffline) {
      setGitState((prev) => (prev === null ? prev : null));
      return;
    }
    let disposed = false;
    const fetchStatus = async () => {
      try {
        const data = await fetchDeduplicatedGitStatus(
          gitProjectId,
          gitStatusPath,
          activeRootNodeId,
          { maxAgeMs: effectiveRefreshVersion > 0 ? 0 : 2_500, statusFetcher: api.git.status },
        );
        if (disposed) return;
        if (!data || data.error || data.notGitRepository) {
          setGitState(null);
          return;
        }
        setGitState({ rootKey: activeRootKey, status: data });
      } catch {
        if (!disposed) setGitState(null);
      }
    };
    void fetchStatus();
    return () => {
      disposed = true;
    };
  }, [activeRootKey, activeRootNodeId, activeRootPath, effectiveRefreshVersion, gitProjectId, gitStatusPath, isNodeOffline]);

  const activeGitStatus = gitState && gitState.rootKey === activeRootKey ? gitState.status : null;
  const hasGitRepo = Boolean(activeGitStatus);

  useEffect(() => {
    if (!activeRootPath || !hasGitRepo || isNodeOffline) return;
    let disposed = false;
    const loadBranches = async () => {
      try {
        const resp = await api.git.branches(gitProjectId, {}, gitStatusPath, activeRootNodeId);
        if (!resp.ok || disposed) return;
        const data = (await resp.json().catch(() => ({}))) as {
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
        setBranchesState({ rootKey: activeRootKey, local, remote });
      } catch {
        // Keep current branch display when branch listing transiently fails.
      }
    };
    void loadBranches();
    return () => {
      disposed = true;
    };
  }, [activeRootKey, activeRootNodeId, activeRootPath, effectiveRefreshVersion, gitProjectId, gitStatusPath, hasGitRepo, isNodeOffline]);

  const gitSummary = useMemo(() => {
    if (!activeGitStatus || !activeRoot) return null;
    const deletedSet = new Set(activeGitStatus.deleted ?? []);
    const addedSet = new Set(activeGitStatus.added ?? []);
    const untrackedSet = new Set((activeGitStatus.untracked ?? []).filter((f) => !addedSet.has(f)));
    const modifiedSet = new Set(
      (activeGitStatus.modified ?? []).filter((f) => !deletedSet.has(f) && !addedSet.has(f) && !untrackedSet.has(f)),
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

    return {
      branch: activeGitStatus.branch || '',
      rootPath: activeGitStatus.repositoryRoot || activeRoot.path,
      totalCount: entries.length,
      entries,
    };
  }, [activeGitStatus, activeRoot]);

  const activeBranches = branchesState && branchesState.rootKey === activeRootKey ? branchesState : null;
  const activeBranchError = branchError && branchError.rootKey === activeRootKey ? branchError.message : null;
  const effectiveGitScope: GitScopeMode = gitSummary ? gitScope : 'all';

  const getGitDecoration = useMemo(() => {
    if (!activeGitStatus || !activeRoot) {
      return () => undefined as FileGitDecoration | undefined;
    }
    return buildGitDecorations([
      {
        projectId: gitProjectId,
        projectPath: activeRoot.path,
        repositoryRoot: activeGitStatus.repositoryRoot || activeRoot.path,
        status: activeGitStatus,
        observedAt: 1,
      },
    ]);
  }, [activeGitStatus, activeRoot, gitProjectId]);

  const handleToggleDirectory = useCallback(
    async (entry: DirectoryEntry) => {
      if (!activeRootPath || isNodeOffline) return;
      const capturedRootKey = activeRootKey;
      const capturedRefresh = effectiveRefreshVersion;
      const dirKey = `${activeRootNodeId}::${normalizePathKey(entry.path)}`;
      const currentlyExpanded = Boolean(expandedDirs[dirKey]);
      if (currentlyExpanded) {
        setExpandedDirs((prev) => ({ ...prev, [dirKey]: false }));
        return;
      }
      setExpandedDirs((prev) => ({ ...prev, [dirKey]: true }));
      if (childrenByDirKey[dirKey] || loadingDirs[dirKey]) return;

      setLoadingDirs((prev) => ({ ...prev, [dirKey]: true }));
      try {
        const resp = await api.browseFilesystem(entry.path, true, activeRootNodeId);
        const data = (await resp.json().catch(() => ({}))) as {
          suggestions?: Array<{
            name?: string;
            path?: string;
            type?: string;
            modified?: string | null;
            isGitRepository?: boolean;
          }>;
        };
        // Guard against stale responses after switching project/root or refreshing.
        if (
          activeRootKeyRef.current !== capturedRootKey
          || effectiveRefreshVersionRef.current !== capturedRefresh
        ) {
          return;
        }
        if (resp.ok && Array.isArray(data.suggestions)) {
          const children: DirectoryEntry[] = data.suggestions
            .filter((item): item is { name: string; path: string; type?: string; modified?: string | null; isGitRepository?: boolean } =>
              Boolean(item && typeof item.name === 'string' && typeof item.path === 'string'),
            )
            .map((item) => ({
              name: item.name,
              path: item.path,
              type: item.type === 'directory' ? 'directory' : 'file',
              modified: typeof item.modified === 'string' ? item.modified : null,
              isGitRepository: Boolean(item.isGitRepository),
            }));
          setChildrenByDirKey((prev) => ({ ...prev, [dirKey]: children }));
        }
      } catch {
        // Keep folder expandable without crashing.
      } finally {
        if (
          activeRootKeyRef.current === capturedRootKey
          && effectiveRefreshVersionRef.current === capturedRefresh
        ) {
          setLoadingDirs((prev) => ({ ...prev, [dirKey]: false }));
        }
      }
    },
    [activeRootKey, activeRootNodeId, activeRootPath, childrenByDirKey, effectiveRefreshVersion, expandedDirs, isNodeOffline, loadingDirs],
  );

  const handleOpenFile = useCallback(
    (filePath: string) => {
      if (!activeRootPath || isNodeOffline) return;
      if (onOpenTaskFile) {
        onOpenTaskFile(filePath, activeRootNodeId);
        return;
      }
      tasksCtx?.workspaceActions?.openTaskFile?.(filePath, activeRootNodeId);
    },
    [activeRootNodeId, activeRootPath, isNodeOffline, onOpenTaskFile, tasksCtx?.workspaceActions],
  );

  const handleCreateMissingReadme = useCallback(async () => {
    if (!activeRootPath || isNodeOffline || isReadOnly || isCreatingReadme) return;
    const readmePath = joinRepoFilePath(activeRootPath, 'README.md');
    setIsCreatingReadme(true);
    try {
      if (workbenchProjectId && typeof api.saveFile === 'function') {
        const heading = selectedTask?.title?.trim() || projectTaskId || '项目说明';
        await api.saveFile(workbenchProjectId, readmePath, `# ${heading}\n\n`, activeRootNodeId);
        setLocalRefreshTick((tick) => tick + 1);
      }
      handleOpenFile(readmePath);
    } catch {
      handleOpenFile(readmePath);
    } finally {
      setIsCreatingReadme(false);
    }
  }, [activeRootNodeId, activeRootPath, handleOpenFile, isCreatingReadme, isNodeOffline, isReadOnly, projectTaskId, selectedTask?.title, workbenchProjectId]);

  const handleCopyPath = useCallback(async (filePath: string) => {
    const ok = await copyTextToClipboard(filePath);
    if (!ok) return;
    setCopiedPath(filePath);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedPath((current) => (current === filePath ? null : current));
      copyTimerRef.current = null;
    }, 1_500);
  }, []);

  const handleSwitchBranch = useCallback(
    async (nextBranch: string) => {
      if (!activeRootPath || !gitSummary || !nextBranch || nextBranch === gitSummary.branch || isSwitchingBranch) {
        return;
      }
      setIsSwitchingBranch(true);
      setBranchError(null);
      try {
        const resp = await api.git.checkout(gitProjectId, nextBranch, gitStatusPath, activeRootNodeId);
        const data = (await resp.json().catch(() => ({}))) as { success?: boolean; error?: string };
        if (!resp.ok || data.error) {
          setBranchError({
            rootKey: activeRootKey,
            message: data.error || `切换分支 ${nextBranch} 失败`,
          });
          return;
        }
        setLocalRefreshTick((tick) => tick + 1);
        window.dispatchEvent(
          new CustomEvent('workbench:git-branch-changed', {
            detail: { rootPath: gitSummary.rootPath, branch: nextBranch },
          }),
        );
      } catch (err) {
        setBranchError({
          rootKey: activeRootKey,
          message: err instanceof Error ? err.message : `切换分支 ${nextBranch} 失败`,
        });
      } finally {
        setIsSwitchingBranch(false);
      }
    },
    [activeRootKey, activeRootNodeId, activeRootPath, gitProjectId, gitStatusPath, gitSummary, isSwitchingBranch],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isCurrentRootSynced = entriesState.rootKey === activeRootKey;

  const rootEntries = useMemo(() => {
    const raw = isCurrentRootSynced ? entriesState.entries : [];
    return sortDirectoryEntries(raw, sortMode);
  }, [entriesState.entries, isCurrentRootSynced, sortMode]);

  const hasProjectReadme = useMemo(
    () => rootEntries.some((entry) => entry.type === 'file' && entry.name.toLowerCase() === 'readme.md'),
    [rootEntries],
  );
  const showCreateReadmeCta = Boolean(
    activeRoot?.kind === 'project-dir'
    && !adHocRoot
    && !isReadOnly
    && !isNodeOffline
    && isCurrentRootSynced
    && !entriesState.isLoading
    && !entriesState.error
    && !normalizedQuery
    && !hasProjectReadme,
  );

  const searchFilteredEntries = useMemo(() => {
    if (!normalizedQuery) return null;
    const byKey = new Map<string, DirectoryEntry>();
    for (const entry of rootEntries) {
      byKey.set(`${activeRootNodeId}::${normalizePathKey(entry.path)}`, entry);
    }
    for (const children of Object.values(childrenByDirKey)) {
      for (const entry of children) {
        byKey.set(`${activeRootNodeId}::${normalizePathKey(entry.path)}`, entry);
      }
    }
    const matched = Array.from(byKey.values()).filter((entry) =>
      entry.name.toLowerCase().includes(normalizedQuery),
    );
    return sortDirectoryEntries(matched, sortMode);
  }, [activeRootNodeId, childrenByDirKey, normalizedQuery, rootEntries, sortMode]);

  const filteredChangedEntries = useMemo(() => {
    if (!gitSummary) return [];
    if (!normalizedQuery) return gitSummary.entries;
    return gitSummary.entries.filter(
      (entry) =>
        entry.fileName.toLowerCase().includes(normalizedQuery)
        || entry.relativePath.toLowerCase().includes(normalizedQuery),
    );
  }, [gitSummary, normalizedQuery]);

  const renderFileActionIcons = (filePath: string) => {
    const isCopied = copiedPath === filePath;
    return (
      <div className="pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover/file:pointer-events-auto group-hover/file:opacity-100 group-focus-within/file:pointer-events-auto group-focus-within/file:opacity-100">
        {onInsertFileReference && !isReadOnly && (
          <button
            type="button"
            data-testid="chat-file-quote-btn"
            aria-label={`引用 ${filePath} 到聊天`}
            title="引用到聊天"
            onClick={(event) => {
              event.stopPropagation();
              onInsertFileReference(filePath);
            }}
            className="flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[var(--surface-active)] hover:text-foreground"
          >
            <CornerUpLeft className="h-3 w-3" />
          </button>
        )}
        <button
          type="button"
          data-testid="chat-file-copy-btn"
          aria-label={`复制路径 ${filePath}`}
          title={isCopied ? '已复制路径' : '复制路径'}
          onClick={(event) => {
            event.stopPropagation();
            void handleCopyPath(filePath);
          }}
          className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          {isCopied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
        </button>
      </div>
    );
  };

  const renderDirectoryTreeRows = (entries: readonly DirectoryEntry[], depth: number): ReactNode =>
    entries.map((entry) => {
      const entryKey = `${activeRootNodeId}::${normalizePathKey(entry.path)}`;
      if (entry.type === 'directory') {
        const isExpanded = Boolean(expandedDirs[entryKey]);
        const isDirLoading = Boolean(loadingDirs[entryKey]);
        const children = childrenByDirKey[entryKey]
          ? sortDirectoryEntries(childrenByDirKey[entryKey], sortMode)
          : [];
        const gitDec = getGitDecoration(entry.path, true);
        const gitStyle = gitDec ? GIT_DECORATION_STYLES[gitDec.status] : null;
        return (
          <div key={entry.path}>
            <div
              data-testid="chat-file-row"
              data-file-type="directory"
              data-file-path={entry.path}
              data-git-status={gitDec?.status}
              style={{ paddingLeft: `${8 + depth * 12}px` }}
              className="group/file relative flex items-center gap-1 rounded-lg py-1 pr-1.5 transition-colors hover:bg-[var(--surface-hover)]"
            >
              <button
                type="button"
                onClick={() => void handleToggleDirectory(entry)}
                title={entry.path}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus:outline-none"
              >
                {isDirLoading ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground/70" />
                ) : isExpanded ? (
                  <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/75" />
                ) : (
                  <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/75" />
                )}
                <Folder
                  className={`h-3.5 w-3.5 shrink-0 ${gitStyle ? gitStyle.badgeClass : 'text-muted-foreground/85'}`}
                />
                <span
                  className={`min-w-0 flex-1 truncate text-xs ${gitStyle ? gitStyle.textClass : 'text-foreground/90'}`}
                >
                  {entry.name}
                </span>
                {gitDec && gitStyle && (
                  <span
                    data-testid="chat-file-git-badge"
                    title={gitStyle.label}
                    className={`shrink-0 font-mono text-[10px] font-semibold transition-opacity group-hover/file:opacity-0 group-focus-within/file:opacity-0 ${gitStyle.badgeClass}`}
                  >
                    ●
                  </span>
                )}
              </button>
              {renderFileActionIcons(entry.path)}
            </div>
            {isExpanded && children.length > 0 && renderDirectoryTreeRows(children, depth + 1)}
          </div>
        );
      }

      const relativeTime = formatCompactRelativeTime(entry.modified);
      const gitDec = getGitDecoration(entry.path, false);
      const gitStyle = gitDec ? GIT_DECORATION_STYLES[gitDec.status] : null;
      return (
        <div
          key={entry.path}
          data-testid="chat-file-row"
          data-file-type="file"
          data-file-path={entry.path}
          data-git-status={gitDec?.status}
          style={{ paddingLeft: `${8 + depth * 12}px` }}
          className="group/file relative flex items-center gap-1.5 rounded-lg py-1 pr-1.5 transition-colors hover:bg-[var(--surface-hover)]"
        >
          <button
            type="button"
            onClick={() => handleOpenFile(entry.path)}
            title={entry.path}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus:outline-none"
          >
            <ProjectFileIcon name={entry.name} />
            <span
              className={`min-w-0 flex-1 truncate text-xs ${gitStyle ? gitStyle.textClass : 'text-foreground/95'}`}
            >
              {entry.name}
            </span>
            {relativeTime && (
              <span
                data-testid="chat-file-mtime"
                className="shrink-0 text-[10px] tabular-nums text-muted-foreground/60 transition-opacity group-hover/file:opacity-0 group-focus-within/file:opacity-0"
              >
                {relativeTime}
              </span>
            )}
            {gitDec && gitStyle && (
              <span
                data-testid="chat-file-git-badge"
                title={gitStyle.label}
                className={`shrink-0 font-mono text-[10px] font-semibold transition-opacity group-hover/file:opacity-0 group-focus-within/file:opacity-0 ${gitStyle.badgeClass}`}
              >
                {gitDec.status}
              </span>
            )}
          </button>
          {renderFileActionIcons(entry.path)}
        </div>
      );
    });

  if (isNodeOffline) {
    return (
      <div
        data-testid="chat-files-panel"
        className="flex min-h-0 flex-1 items-center justify-center px-3 py-8 text-center text-xs text-muted-foreground"
      >
        所属节点当前离线，暂无法浏览项目文件
      </div>
    );
  }

  if (!activeRoot) {
    return (
      <div
        data-testid="chat-files-panel"
        className="flex min-h-0 flex-1 items-center justify-center px-3 py-8 text-center text-xs text-muted-foreground"
      >
        暂无可浏览的项目目录
      </div>
    );
  }

  return (
    <div
      data-testid="chat-files-panel"
      data-active-root-path={activeRoot.path}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* Row 2: frameless light toolbar — root switcher + pure-text sort + frameless light search */}
      <div className="shrink-0 space-y-1.5 border-b border-[var(--surface-hairline)] px-2.5 py-2">
        <div className="flex items-center justify-between gap-2">
          <div ref={rootMenuRef} className="relative min-w-0">
            {roots.length > 1 ? (
              <>
                <button
                  type="button"
                  data-testid="chat-files-root-switcher"
                  aria-haspopup="listbox"
                  aria-expanded={rootMenuOpen}
                  title={activeRoot.path}
                  onClick={() => setRootMenuOpen((prev) => !prev)}
                  className="inline-flex max-w-full items-center gap-1 rounded py-0.5 text-left text-xs font-medium text-foreground/90 transition-colors hover:text-primary focus:outline-none"
                >
                  <span className="truncate">{activeRoot.label}</span>
                  <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/75" />
                </button>
                {rootMenuOpen && (
                  <div
                    data-testid="chat-files-root-menu"
                    role="listbox"
                    aria-label="切换目录"
                    className="absolute left-0 top-full z-30 mt-1 min-w-[168px] max-w-[240px] rounded-xl border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] p-1 shadow-xl"
                  >
                    {roots.map((root) => {
                      const isSelected = `${root.nodeId}::${normalizePathKey(root.path)}` === activeRootKey;
                      return (
                        <button
                          key={root.id}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          data-testid={`chat-files-root-option-${root.id}`}
                          title={root.path}
                          onClick={() => handleSelectRoot(root)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--surface-hover)] ${
                            isSelected ? 'bg-[var(--surface-active)] font-medium text-primary' : 'text-foreground/90'
                          }`}
                        >
                          <span className="truncate">{root.label}</span>
                          {isSelected && <Check className="h-3 w-3 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            ) : (
              <span
                data-testid="chat-files-root-label"
                title={activeRoot.path}
                className="block truncate py-0.5 text-xs font-medium text-foreground/90"
              >
                {activeRoot.label}
              </span>
            )}
          </div>

          <div
            data-testid="chat-files-sort-toggle"
            className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground/70"
          >
            <button
              type="button"
              data-testid="chat-files-sort-recent"
              aria-pressed={sortMode === 'recent'}
              onClick={() => handleSelectSortMode('recent')}
              className={`transition-colors ${
                sortMode === 'recent'
                  ? 'font-medium text-foreground'
                  : 'text-muted-foreground/70 hover:text-foreground'
              }`}
            >
              最近
            </button>
            <span aria-hidden="true" className="text-muted-foreground/40">/</span>
            <button
              type="button"
              data-testid="chat-files-sort-name"
              aria-pressed={sortMode === 'name'}
              onClick={() => handleSelectSortMode('name')}
              className={`transition-colors ${
                sortMode === 'name'
                  ? 'font-medium text-foreground'
                  : 'text-muted-foreground/70 hover:text-foreground'
              }`}
            >
              名称
            </button>
          </div>
        </div>

        <div className="flex h-7 items-center gap-1.5 rounded-full bg-[var(--surface-bubble)] px-2.5">
          <Search className="h-3 w-3 shrink-0 text-muted-foreground/70" />
          <input
            type="text"
            data-testid="chat-files-search-input"
            aria-label="搜索文件"
            placeholder="搜索…"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground/65 focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setSearchQuery('')}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground/70 hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Minimalist frameless Git strip — shown ONLY when active root is a Git repository */}
      {gitSummary && (
        <div
          data-testid="chat-files-git-strip"
          className="shrink-0 border-b border-[var(--surface-hairline)] px-2.5 py-1.5"
        >
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <label className="inline-flex min-w-0 flex-1 items-center gap-1 font-mono text-muted-foreground">
              {isSwitchingBranch ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" />
              ) : (
                <GitBranch className="h-3 w-3 shrink-0" />
              )}
              <select
                data-testid="chat-files-branch-select"
                aria-label="切换 Git 分支"
                title={gitSummary.branch || 'HEAD'}
                value={gitSummary.branch || ''}
                disabled={isSwitchingBranch}
                onChange={(event) => void handleSwitchBranch(event.target.value)}
                className="min-w-0 max-w-full cursor-pointer truncate bg-transparent py-0 font-mono text-[11px] text-foreground/90 focus:outline-none disabled:cursor-wait disabled:opacity-60"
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

            <div
              data-testid="chat-files-git-scope"
              className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground/75"
            >
              <span aria-hidden="true" className="text-muted-foreground/45">·</span>
              <button
                type="button"
                data-testid="chat-files-git-scope-all"
                aria-pressed={effectiveGitScope === 'all'}
                onClick={() => setGitScope('all')}
                className={`transition-colors ${
                  effectiveGitScope === 'all'
                    ? 'font-medium text-foreground'
                    : 'text-muted-foreground/70 hover:text-foreground'
                }`}
              >
                全部
              </button>
              <span aria-hidden="true" className="text-muted-foreground/40">/</span>
              <button
                type="button"
                data-testid="chat-files-git-scope-changes"
                aria-pressed={effectiveGitScope === 'changes'}
                onClick={() => setGitScope('changes')}
                className={`tabular-nums transition-colors ${
                  effectiveGitScope === 'changes'
                    ? 'font-medium text-foreground'
                    : 'text-muted-foreground/70 hover:text-foreground'
                }`}
              >
                {gitSummary.totalCount > 0 ? `变更(${gitSummary.totalCount})` : '变更'}
              </button>
            </div>
          </div>

          {activeBranchError && (
            <div
              role="alert"
              className="mt-1 flex items-start justify-between gap-1.5 text-[11px] text-destructive"
            >
              <span className="min-w-0 break-words">{activeBranchError}</span>
              <button
                type="button"
                aria-label="关闭分支错误提示"
                onClick={() => setBranchError(null)}
                className="shrink-0 text-destructive/80 hover:text-destructive"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main list area — flat, zero nested root header */}
      <div
        data-testid="chat-files-list"
        className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
      >
        {effectiveGitScope === 'changes' && gitSummary ? (
          filteredChangedEntries.length === 0 ? (
            <div className="px-2 py-6 text-center text-[11px] text-muted-foreground">
              {normalizedQuery ? '未找到匹配的变更文件' : '工作区干净'}
            </div>
          ) : (
            <div className="space-y-0.5">
              {filteredChangedEntries.map((entry) => {
                const badge = KIND_BADGE[entry.kind];
                const isDeleted = entry.kind === 'deleted';
                const absPath = joinRepoFilePath(gitSummary.rootPath, entry.relativePath);
                return (
                  <div
                    key={`${entry.kind}:${entry.relativePath}`}
                    data-testid="chat-file-row"
                    data-file-type="file"
                    data-file-path={absPath}
                    className={`group/file relative flex items-center gap-1.5 rounded-lg px-2 py-1 transition-colors ${
                      isDeleted ? 'opacity-65' : 'hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    <button
                      type="button"
                      disabled={isDeleted}
                      onClick={() => handleOpenFile(absPath)}
                      title={`${badge.title} · ${entry.relativePath}`}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus:outline-none disabled:cursor-default"
                    >
                      <ProjectFileIcon name={entry.fileName} />
                      <div className="min-w-0 flex-1">
                        <p className={`truncate text-xs ${isDeleted ? 'text-muted-foreground line-through' : 'text-foreground/95'}`}>
                          {entry.fileName}
                        </p>
                        {entry.dirName && (
                          <p className="truncate font-mono text-[10px] text-muted-foreground/65">
                            {entry.dirName}
                          </p>
                        )}
                      </div>
                      <span
                        className={`shrink-0 font-mono text-[11px] font-semibold transition-opacity ${badge.className} ${
                          isDeleted ? '' : 'group-hover/file:opacity-0 group-focus-within/file:opacity-0'
                        }`}
                      >
                        {badge.letter}
                      </span>
                    </button>
                    {!isDeleted && renderFileActionIcons(absPath)}
                  </div>
                );
              })}
            </div>
          )
        ) : !isCurrentRootSynced || (entriesState.isLoading && rootEntries.length === 0) ? (
          <div className="flex items-center justify-center gap-1.5 px-2 py-8 text-[11px] text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>正在加载文件…</span>
          </div>
        ) : entriesState.error ? (
          <div className="px-2 py-6 text-center text-[11px] text-destructive">
            {entriesState.error}
          </div>
        ) : searchFilteredEntries ? (
          searchFilteredEntries.length === 0 ? (
            <div className="px-2 py-6 text-center text-[11px] text-muted-foreground">
              未找到匹配的文件
            </div>
          ) : (
            <div className="space-y-0.5">
              {searchFilteredEntries.map((entry) => {
                const isDir = entry.type === 'directory';
                const relativeTime = !isDir ? formatCompactRelativeTime(entry.modified) : null;
                const gitDec = getGitDecoration(entry.path, isDir);
                const gitStyle = gitDec ? GIT_DECORATION_STYLES[gitDec.status] : null;
                return (
                  <div
                    key={entry.path}
                    data-testid="chat-file-row"
                    data-file-type={entry.type}
                    data-file-path={entry.path}
                    data-git-status={gitDec?.status}
                    className="group/file relative flex items-center gap-1.5 rounded-lg px-2 py-1 transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (isDir) {
                          void handleToggleDirectory(entry);
                        } else {
                          handleOpenFile(entry.path);
                        }
                      }}
                      title={entry.path}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus:outline-none"
                    >
                      {isDir ? (
                        <Folder
                          className={`h-3.5 w-3.5 shrink-0 ${gitStyle ? gitStyle.badgeClass : 'text-muted-foreground/85'}`}
                        />
                      ) : (
                        <ProjectFileIcon name={entry.name} />
                      )}
                      <span
                        className={`min-w-0 flex-1 truncate text-xs ${gitStyle ? gitStyle.textClass : 'text-foreground/95'}`}
                      >
                        {entry.name}
                      </span>
                      {relativeTime && (
                        <span
                          data-testid="chat-file-mtime"
                          className="shrink-0 text-[10px] tabular-nums text-muted-foreground/60 transition-opacity group-hover/file:opacity-0 group-focus-within/file:opacity-0"
                        >
                          {relativeTime}
                        </span>
                      )}
                      {gitDec && gitStyle && (
                        <span
                          data-testid="chat-file-git-badge"
                          title={gitStyle.label}
                          className={`shrink-0 font-mono text-[10px] font-semibold transition-opacity group-hover/file:opacity-0 group-focus-within/file:opacity-0 ${gitStyle.badgeClass}`}
                        >
                          {isDir ? '●' : gitDec.status}
                        </span>
                      )}
                    </button>
                    {renderFileActionIcons(entry.path)}
                  </div>
                );
              })}
            </div>
          )
        ) : rootEntries.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-[11px] text-muted-foreground">
            <span>目录为空</span>
            {showCreateReadmeCta && (
              <button
                type="button"
                data-testid="chat-files-create-readme-btn"
                disabled={isCreatingReadme}
                onClick={() => void handleCreateMissingReadme()}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 disabled:opacity-50"
              >
                <FilePlus2 className="h-3.5 w-3.5" />
                <span>{isCreatingReadme ? '创建中…' : '新建 README.md'}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-0.5">
            {renderDirectoryTreeRows(rootEntries, 0)}
            {showCreateReadmeCta && (
              <button
                type="button"
                data-testid="chat-files-create-readme-btn"
                disabled={isCreatingReadme}
                onClick={() => void handleCreateMissingReadme()}
                className="mt-1 flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[11px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-primary disabled:opacity-50"
              >
                <FilePlus2 className="h-3.5 w-3.5 shrink-0" />
                <span>{isCreatingReadme ? '正在创建 README.md…' : '新建 README.md'}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

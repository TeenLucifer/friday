import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { Folder, Loader2 } from 'lucide-react';

import {
  canonicalFilePathKey,
  consumePendingRevealFileInTreeRequest,
  FRIDAY_REVEAL_FILE_IN_TREE_EVENT,
  peekPendingRevealFileInTreeRequest,
  stripMacPrivateAlias,
  type RevealFileInTreeRequest,
} from '@/modules/file-tree';
import { isNodeOnline, useNodes } from '@/modules/nodes';
import {
  consumePendingWorkspaceDirectoryRequest,
  FRIDAY_ACTIVE_FILE_CHANGED_EVENT,
  FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT,
  getActiveWorkspaceFile,
  peekPendingWorkspaceDirectoryRequest,
  type ActiveWorkspaceFileSnapshot,
  type RevealWorkspaceDirectoryRequest,
} from '@/shared/filesWorkspaceNav';
import SidebarFileIcon from '@/modules/sidebar/SidebarFileIcon';
import SidebarProjectItem from '@/modules/sidebar/SidebarProjectItem';
import SidebarProjectTree from '@/modules/sidebar/SidebarProjectTree';
import { useTasks } from '@/modules/tasks';
import { api } from '@/shared/api';
import { isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import type { Project } from '@/shared/types';

type FlatFileItem = {
  name: string;
  path: string;
  relativeDir: string;
};

type RawFileTreeEntry = {
  name?: string;
  path?: string;
  type?: string;
  children?: RawFileTreeEntry[];
};

function flattenFileEntries(entries: RawFileTreeEntry[], rootPath: string): FlatFileItem[] {
  const cleanRoot = canonicalFilePathKey(rootPath);
  const displayRoot = stripMacPrivateAlias(rootPath);
  const items: FlatFileItem[] = [];
  const walk = (list: RawFileTreeEntry[]) => {
    for (const entry of list) {
      if (!entry) continue;
      if (entry.type === 'directory' && Array.isArray(entry.children)) {
        walk(entry.children);
        continue;
      }
      if (entry.type !== 'file' || !entry.path) continue;
      const fullPath = entry.path;
      const displayNorm = stripMacPrivateAlias(fullPath);
      const slash = displayNorm.lastIndexOf('/');
      const name = entry.name || (slash >= 0 ? displayNorm.slice(slash + 1) : displayNorm);
      const normKey = canonicalFilePathKey(fullPath);
      let rel = displayNorm;
      if (cleanRoot && normKey.startsWith(`${cleanRoot}/`)) {
        rel = displayNorm.slice(displayRoot.length + 1);
      }
      const relSlash = rel.lastIndexOf('/');
      const relativeDir = relSlash > 0 ? rel.slice(0, relSlash) : '';
      items.push({ name, path: fullPath, relativeDir });
    }
  };
  walk(entries);
  return items;
}

function deriveRootDisplayName(rootPath: string): string {
  const cleaned = rootPath.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || 'workbench';
}

export type SidebarFilesPanelProps = {
  projects: Project[];
  searchQuery: string;
  directoryRefreshVersion: number;
  collapseAllNonce: number;
  createFolderRequestNonce: number;
  t: TFunction;
};

/**
 * Left rail「文件」mode panel: global machine’s real `workbenchRoot` directory tree (zero virtual categories),
 * live filename search, auto-reveal of active preview file, and full right-click / drag-upload preservation.
 */
export default function SidebarFilesPanel(props: SidebarFilesPanelProps) {
  const { activeNodeId, selfPeerId, nodes, getNodeLabel } = useNodes();
  const nodeId = normalizePeerId(activeNodeId, selfPeerId);
  const node = nodes.find((candidate) => candidate.id === nodeId);
  if (!nodeId || (isRemoteNode(nodeId, selfPeerId) && !isNodeOnline(node))) {
    return (
      <div data-testid="sidebar-files-offline" className="px-4 py-6 text-center text-xs text-muted-foreground">
        {nodeId ? `${getNodeLabel(nodeId)} 已离线` : '正在加载机器…'}
      </div>
    );
  }
  // Folder drafts, search results and late callbacks belong to the selected machine only.
  return <NodeFilesTree key={nodeId} {...props} />;
}

function NodeFilesTree({
  projects,
  searchQuery,
  directoryRefreshVersion,
  collapseAllNonce,
  createFolderRequestNonce,
  t,
}: SidebarFilesPanelProps) {
  const { activeNodeId, selfPeerId, setActiveNodeId } = useNodes();
  const {
    workbenchRoot: localWorkbenchRoot,
    workbenchProjectId: localWorkbenchProjectId,
    getNodeSnapshot,
    workspaceActions,
  } = useTasks();

  const normalizedActiveNode = normalizePeerId(activeNodeId, selfPeerId);
  const [activeFile, setActiveFile] = useState<ActiveWorkspaceFileSnapshot | null>(
    () => getActiveWorkspaceFile(),
  );
  const [activeFileRevealNonce, setActiveFileRevealNonce] = useState(0);
  const [revealedDirectory, setRevealedDirectory] = useState<{
    path: string;
    name?: string;
    nonce: number;
  } | null>(null);
  const [localRefreshTick, setLocalRefreshTick] = useState(0);

  // Inline new-folder creation bar (triggered from SidebarHeader folder-plus icon).
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [createFolderError, setCreateFolderError] = useState<string | null>(null);
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  const lastCreateFolderNonceRef = useRef(createFolderRequestNonce);

  useEffect(() => {
    if (createFolderRequestNonce === lastCreateFolderNonceRef.current) return;
    lastCreateFolderNonceRef.current = createFolderRequestNonce;
    setCreatingFolder(true);
    setNewFolderName('');
    setCreateFolderError(null);
    window.requestAnimationFrame(() => {
      newFolderInputRef.current?.focus();
    });
  }, [createFolderRequestNonce]);

  // Listen for active workspace file changes (from tree click, Agent Detail, Chat, Command Palette, or Neovim BufEnter).
  useEffect(() => {
    const handleActiveFileChanged = (event: Event) => {
      const detail = (event as CustomEvent<ActiveWorkspaceFileSnapshot | null>).detail ?? null;
      setActiveFile(detail);
      if (detail?.filePath) {
        setActiveFileRevealNonce((n) => n + 1);
      }
    };
    window.addEventListener(FRIDAY_ACTIVE_FILE_CHANGED_EVENT, handleActiveFileChanged);
    return () => window.removeEventListener(FRIDAY_ACTIVE_FILE_CHANGED_EVENT, handleActiveFileChanged);
  }, []);

  // Listen for explicit "locate in file tree" / re-activation reveal requests.
  useEffect(() => {
    const applyRevealFileRequest = (request: RevealFileInTreeRequest | null) => {
      if (!request?.filePath) return;
      const targetNode = request.nodeId
        ? normalizePeerId(request.nodeId, selfPeerId)
        : normalizedActiveNode;
      if (targetNode && targetNode !== normalizedActiveNode) {
        setActiveNodeId(targetNode);
        return;
      }
      consumePendingRevealFileInTreeRequest(request.requestId);
      setActiveFile({ filePath: request.filePath, nodeId: normalizedActiveNode });
      setActiveFileRevealNonce((n) => n + 1);
    };
    const handleRevealFileEvent = (event: Event) => {
      const detail = (event as CustomEvent<RevealFileInTreeRequest | undefined>).detail ?? null;
      applyRevealFileRequest(detail);
    };
    window.addEventListener(FRIDAY_REVEAL_FILE_IN_TREE_EVENT, handleRevealFileEvent);
    applyRevealFileRequest(peekPendingRevealFileInTreeRequest());
    return () => window.removeEventListener(FRIDAY_REVEAL_FILE_IN_TREE_EVENT, handleRevealFileEvent);
  }, [normalizedActiveNode, selfPeerId, setActiveNodeId]);

  // Listen for explicit directory reveal requests (Kanban open dir, Task repo pill, Team workspace, terminal/chat dir click).
  useEffect(() => {
    const applyRevealRequest = (request: RevealWorkspaceDirectoryRequest | null) => {
      if (!request?.path) return;
      const targetNode = request.nodeId
        ? normalizePeerId(request.nodeId, selfPeerId)
        : normalizedActiveNode;
      if (targetNode && targetNode !== normalizedActiveNode) {
        setActiveNodeId(targetNode);
        return;
      }
      consumePendingWorkspaceDirectoryRequest(request.requestId);
      setRevealedDirectory((prev) => ({
        path: request.path,
        name: request.name,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    };
    const handleRevealEvent = (event: Event) => {
      const detail = (event as CustomEvent<RevealWorkspaceDirectoryRequest | undefined>).detail ?? null;
      applyRevealRequest(detail);
    };
    window.addEventListener(FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT, handleRevealEvent);
    applyRevealRequest(peekPendingWorkspaceDirectoryRequest());
    return () => window.removeEventListener(FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT, handleRevealEvent);
  }, [normalizedActiveNode, selfPeerId, setActiveNodeId]);

  const nodeSnapshot = getNodeSnapshot?.(normalizedActiveNode);
  const isRemoteTarget = isRemoteNode(normalizedActiveNode, selfPeerId);

  const resolvedRootPath = useMemo(() => {
    const fromSnapshot = nodeSnapshot?.workbenchRoot?.trim();
    if (fromSnapshot) return fromSnapshot;
    if (!isRemoteTarget && localWorkbenchRoot?.trim()) {
      return localWorkbenchRoot.trim();
    }
    const matched = projects.find((proj) => {
      const pNode = typeof proj.nodeId === 'string' ? normalizePeerId(proj.nodeId, selfPeerId) : null;
      return isRemoteTarget ? pNode === normalizedActiveNode : !pNode || pNode === normalizedActiveNode;
    });
    return matched?.fullPath || matched?.path || '';
  }, [isRemoteTarget, localWorkbenchRoot, nodeSnapshot?.workbenchRoot, normalizedActiveNode, projects, selfPeerId]);

  const resolvedProjectId = useMemo(() => {
    const fromSnapshot = nodeSnapshot?.workbenchProjectId?.trim();
    if (fromSnapshot) return fromSnapshot;
    if (!isRemoteTarget && localWorkbenchProjectId?.trim()) {
      return localWorkbenchProjectId.trim();
    }
    return `workbench:${normalizedActiveNode}`;
  }, [isRemoteTarget, localWorkbenchProjectId, nodeSnapshot?.workbenchProjectId, normalizedActiveNode]);

  const rootProject = useMemo<Project | null>(() => {
    if (!resolvedRootPath) return null;
    return {
      projectId: resolvedProjectId,
      name: deriveRootDisplayName(resolvedRootPath),
      displayName: deriveRootDisplayName(resolvedRootPath),
      path: resolvedRootPath,
      fullPath: resolvedRootPath,
      nodeId: normalizedActiveNode,
    };
  }, [normalizedActiveNode, resolvedProjectId, resolvedRootPath]);

  const matchingActiveFilePath = useMemo(() => {
    if (!activeFile?.filePath) return null;
    if (normalizePeerId(activeFile.nodeId, selfPeerId) !== normalizedActiveNode) return null;
    return activeFile.filePath;
  }, [activeFile, normalizedActiveNode, selfPeerId]);

  const treeProjects = useMemo<Project[]>(() => {
    const list: Project[] = rootProject ? [rootProject] : [];
    const rootKey = resolvedRootPath ? canonicalFilePathKey(resolvedRootPath) : '';
    const isInsideRoot = (candidateKey: string, existingRootKey: string) =>
      Boolean(
        existingRootKey
        && candidateKey
        && (candidateKey === existingRootKey
          || candidateKey.startsWith(existingRootKey === '/' ? '/' : `${existingRootKey}/`)),
      );

    const targetPath = revealedDirectory?.path?.trim();
    if (targetPath) {
      const targetKey = canonicalFilePathKey(targetPath);
      if (targetKey && !isInsideRoot(targetKey, rootKey)) {
        const displayName = revealedDirectory?.name?.trim() || deriveRootDisplayName(targetPath);
        list.push({
          projectId: `dir:${normalizedActiveNode}:${targetKey}`,
          name: displayName,
          displayName,
          path: targetPath,
          fullPath: targetPath,
          nodeId: normalizedActiveNode,
        });
      }
    }

    if (matchingActiveFilePath) {
      const activeKey = canonicalFilePathKey(matchingActiveFilePath);
      const alreadyCovered = list.some((proj) => isInsideRoot(activeKey, canonicalFilePathKey(proj.fullPath || proj.path || '')));
      if (!alreadyCovered) {
        const parentDir = matchingActiveFilePath.replace(/[\\/][^\\/]+$/, '');
        const parentKey = canonicalFilePathKey(parentDir);
        if (parentDir && parentKey) {
          const displayName = deriveRootDisplayName(parentDir);
          list.push({
            projectId: `filedir:${normalizedActiveNode}:${parentKey}`,
            name: displayName,
            displayName,
            path: parentDir,
            fullPath: parentDir,
            nodeId: normalizedActiveNode,
          });
        }
      }
    }
    return list;
  }, [
    matchingActiveFilePath,
    normalizedActiveNode,
    resolvedRootPath,
    revealedDirectory?.name,
    revealedDirectory?.path,
    rootProject,
  ]);

  // Flat filename search index (only fetched when user types in search box).
  const trimmedSearch = searchQuery.trim().toLowerCase();
  const [searchIndexState, setSearchIndexState] = useState<{
    key: string;
    loading: boolean;
    items: FlatFileItem[];
  }>({ key: '', loading: false, items: [] });

  const searchIndexKey = `${normalizedActiveNode}:${resolvedProjectId}:${directoryRefreshVersion + localRefreshTick}`;

  useEffect(() => {
    if (!trimmedSearch || !resolvedProjectId || !resolvedRootPath) return undefined;
    if (searchIndexState.key === searchIndexKey && !searchIndexState.loading) return undefined;
    let cancelled = false;
    setSearchIndexState((prev) => ({ ...prev, key: searchIndexKey, loading: true }));
    void (async () => {
      try {
        const resp = await api.getFiles(resolvedProjectId, {}, normalizedActiveNode);
        if (!resp.ok || cancelled) {
          if (!cancelled) setSearchIndexState({ key: searchIndexKey, loading: false, items: [] });
          return;
        }
        const json = (await resp.json()) as unknown;
        const entries = Array.isArray(json) ? (json as RawFileTreeEntry[]) : [];
        if (!cancelled) {
          setSearchIndexState({
            key: searchIndexKey,
            loading: false,
            items: flattenFileEntries(entries, resolvedRootPath),
          });
        }
      } catch {
        if (!cancelled) setSearchIndexState({ key: searchIndexKey, loading: false, items: [] });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    normalizedActiveNode,
    resolvedProjectId,
    resolvedRootPath,
    searchIndexKey,
    searchIndexState.key,
    searchIndexState.loading,
    trimmedSearch,
  ]);

  const filteredSearchItems = useMemo(() => {
    if (!trimmedSearch) return [];
    const results: FlatFileItem[] = [];
    for (const item of searchIndexState.items) {
      const hay = `${item.name} ${item.relativeDir}`.toLowerCase();
      if (hay.includes(trimmedSearch)) {
        results.push(item);
        if (results.length >= 80) break;
      }
    }
    return results;
  }, [searchIndexState.items, trimmedSearch]);

  const handleOpenFile = useCallback(
    (filePath: string) => {
      workspaceActions?.openTaskFile?.(filePath, normalizedActiveNode);
    },
    [normalizedActiveNode, workspaceActions],
  );

  async function handleConfirmCreateFolder() {
    const cleanName = newFolderName.trim().replace(/^[\\/]+|[\\/]+$/g, '');
    if (!cleanName || !resolvedRootPath) {
      setCreatingFolder(false);
      return;
    }
    const sep = resolvedRootPath.includes('\\') && !resolvedRootPath.includes('/') ? '\\' : '/';
    const targetPath = `${resolvedRootPath.replace(/[\\/]+$/, '')}${sep}${cleanName}`;
    try {
      const resp = await api.createFolder(targetPath, normalizedActiveNode);
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({}));
        setCreateFolderError((body as { error?: string }).error || '创建文件夹失败');
        return;
      }
      setCreatingFolder(false);
      setNewFolderName('');
      setCreateFolderError(null);
      setLocalRefreshTick((tick) => tick + 1);
    } catch (err) {
      setCreateFolderError(err instanceof Error ? err.message : '创建文件夹失败');
    }
  }

  const handleLocateInTree = useCallback(
    (targetPath: string, type: 'file' | 'directory') => {
      if (type === 'directory') {
        setRevealedDirectory((prev) => ({
          path: targetPath,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      } else {
        setActiveFile({ filePath: targetPath, nodeId: normalizedActiveNode });
        setActiveFileRevealNonce((n) => n + 1);
      }
    },
    [normalizedActiveNode],
  );

  return (
    <div
      data-testid="sidebar-files-panel"
      data-node-id={normalizedActiveNode}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Inline new folder creator */}
      {creatingFolder && (
        <div className="shrink-0 border-y border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--surface-bubble)_60%,transparent)] px-2.5 py-1.5">
          <div className="flex items-center gap-1.5">
            <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={newFolderInputRef}
              type="text"
              data-testid="files-new-folder-input"
              aria-label="新建文件夹名称"
              placeholder="输入文件夹名，回车创建"
              value={newFolderName}
              onChange={(event) => {
                setNewFolderName(event.target.value);
                setCreateFolderError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void handleConfirmCreateFolder();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setCreatingFolder(false);
                  setCreateFolderError(null);
                }
              }}
              className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
            />
          </div>
          {createFolderError && (
            <p className="mt-1 text-[11px] text-destructive">{createFolderError}</p>
          )}
        </div>
      )}

      {/* Main directory tree or search results */}
      <div className="min-h-0 flex-1 overflow-hidden px-1">
        {trimmedSearch ? (
          <div
            data-testid="sidebar-files-search-results"
            className="h-full overflow-y-auto px-1.5 py-1"
          >
            {searchIndexState.loading && filteredSearchItems.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>检索文件中…</span>
              </div>
            ) : filteredSearchItems.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">
                未找到匹配「{searchQuery.trim()}」的文件
              </div>
            ) : (
              <ul className="space-y-0.5">
                {filteredSearchItems.map((item) => {
                  const isActive = Boolean(
                    matchingActiveFilePath
                    && canonicalFilePathKey(item.path) === canonicalFilePathKey(matchingActiveFilePath),
                  );
                  return (
                    <li key={item.path}>
                      <button
                        type="button"
                        data-testid="sidebar-files-search-item"
                        data-active-file={isActive ? 'true' : undefined}
                        title={item.path}
                        onClick={() => handleOpenFile(item.path)}
                        className={`flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs transition-colors ${
                          isActive
                            ? 'bg-[color-mix(in_srgb,var(--gba-blue)_20%,transparent)] font-medium text-foreground'
                            : 'text-foreground/90 hover:bg-[var(--surface-hover)]'
                        }`}
                      >
                        <SidebarFileIcon name={item.name} />
                        <span className="min-w-0 flex-1 truncate">{item.name}</span>
                        {item.relativeDir && (
                          <span className="max-w-[45%] shrink-0 truncate text-[10px] text-muted-foreground">
                            {item.relativeDir}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : treeProjects.length === 0 ? (
          <div
            data-testid="sidebar-files-loading"
            className="flex h-full items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>正在加载节点工作台目录…</span>
          </div>
        ) : (
          <SidebarProjectTree
            key={normalizedActiveNode}
            projects={treeProjects}
            selectedProject={treeProjects.length > 1 ? treeProjects[treeProjects.length - 1] ?? rootProject : rootProject ?? treeProjects[0] ?? null}
            revealMatches={false}
            expandRootsByDefault
            activeFilePath={matchingActiveFilePath}
            activeFileRevealNonce={activeFileRevealNonce}
            revealDirectoryPath={revealedDirectory?.path ?? null}
            revealDirectoryNonce={revealedDirectory?.nonce ?? 0}
            collapseAllNonce={collapseAllNonce}
            directoryRefreshVersion={directoryRefreshVersion + localRefreshTick}
            nodeId={normalizedActiveNode}
            uploadRootPath={resolvedRootPath}
            onOpenFile={handleOpenFile}
            onLocateInTree={handleLocateInTree}
            renderProject={(project, toggleDirectory, _expanded, git) => (
              <SidebarProjectItem
                project={project}
                gitDecoration={git}
                onToggleDirectory={toggleDirectory}
              />
            )}
            t={t}
          />
        )}
      </div>
    </div>
  );
}

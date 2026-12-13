import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { ChevronDown, Folder, Loader2 } from 'lucide-react';

import { canonicalFilePathKey, stripMacPrivateAlias } from '@/modules/file-tree';
import { isNodeOnline, useNodes } from '@/modules/nodes';
import {
  FRIDAY_ACTIVE_FILE_CHANGED_EVENT,
  getActiveWorkspaceFile,
  type ActiveWorkspaceFileSnapshot,
} from '@/modules/project-workspace';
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
 * Left rail「文件」mode panel: node switcher + real `workbenchRoot` directory tree (zero virtual categories),
 * live filename search, auto-reveal of active preview file, and full right-click / drag-upload preservation.
 */
export default function SidebarFilesPanel({
  projects,
  searchQuery,
  directoryRefreshVersion,
  collapseAllNonce,
  createFolderRequestNonce,
  t,
}: SidebarFilesPanelProps) {
  const {
    nodes,
    onlineNodes,
    activeNodeId,
    setActiveNodeId,
    selfPeerId,
    getNodeLabel,
  } = useNodes();
  const {
    workbenchRoot: localWorkbenchRoot,
    workbenchProjectId: localWorkbenchProjectId,
    getNodeSnapshot,
    workspaceActions,
  } = useTasks();

  const normalizedActiveNode = normalizePeerId(activeNodeId, selfPeerId);
  const [nodeMenuOpen, setNodeMenuOpen] = useState(false);
  const nodeMenuRef = useRef<HTMLDivElement | null>(null);
  const [activeFile, setActiveFile] = useState<ActiveWorkspaceFileSnapshot | null>(
    () => getActiveWorkspaceFile(),
  );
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
      if (detail?.nodeId) {
        const targetNode = normalizePeerId(detail.nodeId, selfPeerId);
        if (targetNode && targetNode !== normalizedActiveNode) {
          setActiveNodeId(targetNode);
        }
      }
    };
    window.addEventListener(FRIDAY_ACTIVE_FILE_CHANGED_EVENT, handleActiveFileChanged);
    return () => window.removeEventListener(FRIDAY_ACTIVE_FILE_CHANGED_EVENT, handleActiveFileChanged);
  }, [normalizedActiveNode, selfPeerId, setActiveNodeId]);

  // Close node switcher menu on outside click or Escape.
  useEffect(() => {
    if (!nodeMenuOpen) return undefined;
    const onMouseDown = (event: MouseEvent) => {
      if (nodeMenuRef.current && !nodeMenuRef.current.contains(event.target as Node)) {
        setNodeMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setNodeMenuOpen(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [nodeMenuOpen]);

  const sortedOnlineNodes = useMemo(() => {
    const source = Array.isArray(onlineNodes) && onlineNodes.length > 0
      ? onlineNodes
      : nodes.filter((node) => isNodeOnline(node));
    return [...source].sort((a, b) =>
      a.isLocal === b.isLocal
        ? (a.displayName || a.name || a.id).localeCompare(b.displayName || b.name || b.id, 'zh-CN')
        : a.isLocal
          ? -1
          : 1,
    );
  }, [nodes, onlineNodes]);

  const currentNodeRecord = useMemo(
    () =>
      nodes.find((node) => normalizePeerId(node.id, selfPeerId) === normalizedActiveNode)
      ?? sortedOnlineNodes[0]
      ?? null,
    [nodes, normalizedActiveNode, selfPeerId, sortedOnlineNodes],
  );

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

  const handleConfirmCreateFolder = useCallback(async () => {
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
  }, [newFolderName, normalizedActiveNode, resolvedRootPath]);

  const matchingActiveFilePath = useMemo(() => {
    if (!activeFile?.filePath) return null;
    if (normalizePeerId(activeFile.nodeId, selfPeerId) !== normalizedActiveNode) return null;
    return activeFile.filePath;
  }, [activeFile, normalizedActiveNode, selfPeerId]);

  const currentNodeDisplayName =
    currentNodeRecord?.displayName
    || currentNodeRecord?.name
    || getNodeLabel(normalizedActiveNode)
    || '本机';
  const currentNodeOnline = currentNodeRecord ? isNodeOnline(currentNodeRecord) : true;

  return (
    <div
      data-testid="sidebar-files-panel"
      data-node-id={normalizedActiveNode}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Compact single-row node switcher matching r2-read.png */}
      <div ref={nodeMenuRef} className="relative shrink-0 px-2.5 pb-1.5 pt-0.5">
        <button
          type="button"
          data-testid="files-node-switcher"
          aria-haspopup={sortedOnlineNodes.length > 1 ? 'menu' : undefined}
          aria-expanded={sortedOnlineNodes.length > 1 ? nodeMenuOpen : undefined}
          onClick={() => {
            if (sortedOnlineNodes.length > 1) {
              setNodeMenuOpen((prev) => !prev);
            }
          }}
          className={`flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs font-medium text-foreground transition-colors ${
            sortedOnlineNodes.length > 1 ? 'hover:bg-[var(--surface-hover)]' : 'cursor-default'
          }`}
        >
          <span
            aria-hidden="true"
            className={`h-2 w-2 shrink-0 rounded-full ${
              currentNodeOnline ? 'bg-emerald-500' : 'bg-muted-foreground/50'
            }`}
          />
          <span className="min-w-0 flex-1 truncate">{currentNodeDisplayName}</span>
          {sortedOnlineNodes.length > 1 && (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
          )}
        </button>

        {nodeMenuOpen && sortedOnlineNodes.length > 1 && (
          <div
            role="menu"
            data-testid="files-node-switcher-menu"
            className="friday-gba-menu friday-gba-step-enter absolute left-2.5 right-2.5 top-[calc(100%+2px)] z-40 p-1.5"
          >
            {sortedOnlineNodes.map((node) => {
              const nid = normalizePeerId(node.id, selfPeerId);
              const selected = nid === normalizedActiveNode;
              return (
                <button
                  key={node.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  data-testid={`files-node-option-${nid}`}
                  onClick={() => {
                    setNodeMenuOpen(false);
                    setActiveNodeId(nid);
                  }}
                  className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors ${
                    selected
                      ? 'bg-[var(--gba-cta)] font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                  }`}
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                  <span className="min-w-0 flex-1 truncate">{node.displayName || node.name}</span>
                  {node.isLocal && (
                    <span className="shrink-0 text-[10px] text-muted-foreground">本机</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Inline new folder creator */}
      {creatingFolder && (
        <div className="shrink-0 border-y border-[var(--surface-hairline)] bg-[var(--surface-bubble)]/60 px-2.5 py-1.5">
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
                            ? 'bg-[var(--gba-blue)]/20 font-medium text-foreground'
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
        ) : !rootProject ? (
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
            projects={[rootProject]}
            selectedProject={rootProject}
            revealMatches={false}
            expandRootsByDefault
            activeFilePath={matchingActiveFilePath}
            collapseAllNonce={collapseAllNonce}
            directoryRefreshVersion={directoryRefreshVersion + localRefreshTick}
            nodeId={normalizedActiveNode}
            uploadRootPath={resolvedRootPath}
            onOpenFile={handleOpenFile}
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

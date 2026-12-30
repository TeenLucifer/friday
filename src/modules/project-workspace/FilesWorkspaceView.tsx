import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen } from 'lucide-react';

import { FileReadOnlyViewer, type FileReadOnlyViewerProps } from '@/modules/code-editor';
import { requestRevealFileInTree, useNodeFileTreeWatch } from '@/modules/file-tree';
import { useNodes } from '@/modules/nodes';
import { FileWorkspaceTabBar } from '@/modules/project-workspace/components/FileWorkspaceTabBar';
import {
  consumePendingWorkspaceFileRequest,
  FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT,
  peekPendingWorkspaceFileRequest,
  publishActiveWorkspaceFile,
  type OpenWorkspaceFileRequest,
  type WorkspaceFileReturnTarget,
} from '@/modules/project-workspace/filesWorkspaceNav';
import { isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';

const MAX_OPEN_TABS_PER_NODE = 24;

type TabViewMode = NonNullable<FileReadOnlyViewerProps['initialViewMode']>;

type WorkspaceFileTab = {
  filePath: string;
  fileName: string;
  projectId?: string;
  projectPath?: string;
  nodeId: string;
  line?: number;
  requestId?: number;
  diffInfo?: OpenWorkspaceFileRequest['diffInfo'];
  returnTo?: WorkspaceFileReturnTarget | null;
  fromEditorSync?: boolean;
  /** In-memory unsaved inline editor draft preserved across tab switches. */
  draft: string | null;
  /** True when this tab has unsaved inline edits. */
  isDirty: boolean;
  /** Last explicit viewer mode selected on this tab (defaults to preview when undefined). */
  viewMode?: TabViewMode;
  /** Monotonic activation order used to evict the least-recently-used tab at the 24-tab cap. */
  lastAccessedSeq: number;
};

type NodeWorkspaceTabsState = {
  tabs: WorkspaceFileTab[];
  activeTabPath: string | null;
};

function extractFileName(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean || '文件';
}

function normalizeWorkspaceTabPathKey(filePath: string): string {
  const slashed = filePath.trim().replace(/\\/g, '/');
  const trimmed = slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed;
  if (/^[a-z]:/i.test(trimmed) || trimmed.startsWith('//')) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

function tabsMatchPath(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  return normalizeWorkspaceTabPathKey(a) === normalizeWorkspaceTabPathKey(b);
}

function remapWorkspaceFilePath(
  currentPath: string,
  oldPath: string,
  newPath: string,
  type: 'file' | 'directory',
): string | null {
  if (!currentPath || !oldPath || !newPath) return null;
  const normCurrent = currentPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normOld = oldPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normNew = newPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const caseInsensitive = /^[a-z]:|^\/\//i.test(normCurrent) || /^[a-z]:|^\/\//i.test(normOld);
  const cmpCurrent = caseInsensitive ? normCurrent.toLowerCase() : normCurrent;
  const cmpOld = caseInsensitive ? normOld.toLowerCase() : normOld;
  const preserveSeparator = (mapped: string) =>
    currentPath.includes('\\') && !currentPath.includes('/') ? mapped.replace(/\//g, '\\') : mapped;

  if (cmpCurrent === cmpOld) return preserveSeparator(normNew);
  if (type === 'directory' && cmpCurrent.startsWith(`${cmpOld}/`)) {
    return preserveSeparator(`${normNew}${normCurrent.slice(normOld.length)}`);
  }
  return null;
}

function evictTabIfOverLimit(tabs: WorkspaceFileTab[], activePath: string): WorkspaceFileTab[] {
  if (tabs.length <= MAX_OPEN_TABS_PER_NODE) return tabs;
  const candidates = tabs
    .map((tab, index) => ({ tab, index }))
    .filter(({ tab }) => !tabsMatchPath(tab.filePath, activePath));
  if (candidates.length === 0) return tabs.slice(-MAX_OPEN_TABS_PER_NODE);

  // Prefer evicting the least-recently-used clean tab so unsaved drafts stay protected.
  const cleanCandidates = candidates.filter(({ tab }) => !tab.isDirty);
  const pool = cleanCandidates.length > 0 ? cleanCandidates : candidates;
  let victim = pool[0];
  for (let i = 1; i < pool.length; i += 1) {
    if (pool[i].tab.lastAccessedSeq < victim.tab.lastAccessedSeq) {
      victim = pool[i];
    }
  }
  return tabs.filter((_, idx) => idx !== victim.index);
}

function upsertNodeFileTab(
  previous: NodeWorkspaceTabsState | undefined,
  request: OpenWorkspaceFileRequest,
  nodeId: string,
  accessSeq: number,
): NodeWorkspaceTabsState {
  const existingTabs = previous?.tabs ?? [];
  const prevActiveTab = existingTabs.find((tab) => tabsMatchPath(tab.filePath, previous?.activeTabPath));
  const matchIndex = existingTabs.findIndex((tab) => tabsMatchPath(tab.filePath, request.filePath));
  const resolvedName = request.fileName || extractFileName(request.filePath);

  if (matchIndex >= 0) {
    const existing = existingTabs[matchIndex];
    const updated: WorkspaceFileTab = {
      ...existing,
      filePath: request.filePath,
      fileName: resolvedName,
      projectId: request.projectId ?? existing.projectId,
      projectPath: request.projectPath ?? existing.projectPath,
      nodeId,
      line: request.line,
      requestId: request.requestId ?? existing.requestId,
      diffInfo: request.diffInfo,
      returnTo: request.returnTo ?? existing.returnTo,
      fromEditorSync: request.fromEditorSync,
      viewMode: request.fromEditorSync ? 'neovim' : existing.viewMode,
      lastAccessedSeq: accessSeq,
    };
    const nextTabs = existingTabs.map((tab, idx) => (idx === matchIndex ? updated : tab));
    return { tabs: nextTabs, activeTabPath: updated.filePath };
  }

  const created: WorkspaceFileTab = {
    filePath: request.filePath,
    fileName: resolvedName,
    projectId: request.projectId,
    projectPath: request.projectPath,
    nodeId,
    line: request.line,
    requestId: request.requestId,
    diffInfo: request.diffInfo,
    returnTo: request.returnTo ?? prevActiveTab?.returnTo,
    fromEditorSync: request.fromEditorSync,
    draft: null,
    isDirty: false,
    viewMode: request.fromEditorSync ? 'neovim' : undefined,
    lastAccessedSeq: accessSeq,
  };
  const nextTabs = evictTabIfOverLimit([...existingTabs, created], created.filePath);
  return { tabs: nextTabs, activeTabPath: created.filePath };
}

type FilesWorkspaceViewProps = {
  isActive?: boolean;
  onReturnToSource?: (target: WorkspaceFileReturnTarget) => void;
};

/* The Files dock keeps each node's open tabs and viewer mounted across panel switches. */
function FilesWorkspaceView({ onReturnToSource, isActive = true }: FilesWorkspaceViewProps) {
  const { activeNodeId, selfPeerId, nodes, setActiveNodeId, getNodeLabel } = useNodes();
  const selected = normalizePeerId(activeNodeId, selfPeerId);
  // Keeps per-node ordered multi-file tabs (max 24, with in-memory drafts) mounted across node switches.
  const [nodeTabs, setNodeTabs] = useState(() => new Map<string, NodeWorkspaceTabsState>());
  const accessSeqRef = useRef(0);

  const nextAccessSeq = useCallback(() => {
    accessSeqRef.current += 1;
    return accessSeqRef.current;
  }, []);

  useEffect(() => {
    if (!selfPeerId) return;
    const open = (request: OpenWorkspaceFileRequest) => {
      const node = normalizePeerId(request.nodeId || selected, selfPeerId);
      consumePendingWorkspaceFileRequest(request.requestId);
      if (request.nodeId && !request.fromEditorSync) setActiveNodeId(node);
      if (isRemoteNode(node, selfPeerId) && !nodes.some((candidate) => candidate.id === node && candidate.status === 'online')) return;
      const seq = nextAccessSeq();
      setNodeTabs((prev) => {
        const next = new Map(prev);
        next.set(node, upsertNodeFileTab(prev.get(node), request, node, seq));
        return next;
      });
    };
    const handleOpenFile = (event: Event) => {
      const request = (event as CustomEvent<OpenWorkspaceFileRequest>).detail;
      if (request?.filePath) open(request);
    };
    window.addEventListener(FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT, handleOpenFile);
    const pending = peekPendingWorkspaceFileRequest();
    if (pending) open(pending);
    return () => window.removeEventListener(FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT, handleOpenFile);
  }, [nextAccessSeq, nodes, selected, selfPeerId, setActiveNodeId]);

  const updateNodeState = useCallback(
    (nodeId: string, updater: (previous: NodeWorkspaceTabsState) => NodeWorkspaceTabsState) => {
      setNodeTabs((prev) => {
        const current = prev.get(nodeId);
        if (!current) return prev;
        const updated = updater(current);
        if (updated === current) return prev;
        return new Map(prev).set(nodeId, updated);
      });
    },
    [],
  );

  const offline = isRemoteNode(selected, selfPeerId) && !nodes.some((node) => node.id === selected && node.status === 'online');
  const selectedNodeState = !offline ? nodeTabs.get(selected) : undefined;
  const activeTabForSelected = selectedNodeState?.tabs.find((tab) =>
    tabsMatchPath(tab.filePath, selectedNodeState.activeTabPath),
  ) ?? selectedNodeState?.tabs[0];
  const filePath = activeTabForSelected?.filePath;
  const activeRequestId = activeTabForSelected?.requestId;

  useEffect(() => {
    publishActiveWorkspaceFile(filePath ? { filePath, nodeId: selected } : null);
    if (filePath && isActive) {
      requestRevealFileInTree({ filePath, nodeId: selected, openWorkspace: false });
    }
  }, [activeRequestId, filePath, isActive, selected]);

  return (
    <>
      {!filePath && (
        <div data-testid="files-workspace-empty" className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-muted-foreground">
          <FolderOpen className="h-9 w-9 opacity-45" aria-hidden />
          {offline ? <p>{getNodeLabel(selected)} 已离线</p> : (
            <>
              <p className="text-sm font-medium">选择一个文件开始阅读</p>
              <p className="text-xs">从左侧文件树浏览已打开的项目文件夹，或通过 ⌘K 搜索任意文件</p>
              <button
                type="button"
                data-testid="files-workspace-open-folder-btn"
                onClick={() => {
                  window.dispatchEvent(
                    new CustomEvent('friday:open-folder-picker', {
                      detail: { nodeId: selected },
                    }),
                  );
                }}
                className="friday-gba-btn-secondary mt-1 inline-flex h-8 items-center gap-1.5 px-3 text-xs font-medium text-foreground"
              >
                <FolderOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>打开文件夹</span>
              </button>
            </>
          )}
        </div>
      )}
      {Array.from(nodeTabs, ([node, tabState]) => (
        <NodeFileView
          key={node}
          resolvedNodeId={node}
          nodeState={tabState}
          selected={node === selected && !offline}
          isActive={isActive}
          nextAccessSeq={nextAccessSeq}
          updateNodeState={updateNodeState}
          onReturnToSource={onReturnToSource}
        />
      ))}
    </>
  );
}

function NodeFileView({
  resolvedNodeId,
  nodeState,
  isActive,
  selected,
  nextAccessSeq,
  updateNodeState,
  onReturnToSource,
}: FilesWorkspaceViewProps & {
  resolvedNodeId: string;
  nodeState: NodeWorkspaceTabsState;
  selected: boolean;
  nextAccessSeq: () => number;
  updateNodeState: (
    node: string,
    updater: (previous: NodeWorkspaceTabsState) => NodeWorkspaceTabsState,
  ) => void;
}) {
  const { nodes, selfPeerId, getNodeLabel } = useNodes();
  const tabs = nodeState.tabs;
  const activeTab = useMemo(
    () =>
      tabs.find((tab) => tabsMatchPath(tab.filePath, nodeState.activeTabPath))
      ?? tabs[0]
      ?? null,
    [nodeState.activeTabPath, tabs],
  );
  const activeFilePath = activeTab?.filePath ?? '';
  const returnTarget = activeTab?.returnTo;
  // Scope branch changes and disk notifications to this node's reader.
  const [reloadToken, setReloadToken] = useState(0);
  const isRemote = isRemoteNode(resolvedNodeId, selfPeerId);
  const nodeRecord = useMemo(
    () => nodes.find((n) => normalizePeerId(n.id, selfPeerId) === resolvedNodeId) ?? null,
    [nodes, resolvedNodeId, selfPeerId],
  );
  const resolvedNodeName =
    nodeRecord?.displayName
    || nodeRecord?.name
    || getNodeLabel(resolvedNodeId)
    || resolvedNodeId;

  // Reload preview on Git branch switch when this node is active.
  useEffect(() => {
    if (!activeFilePath || !selected) return undefined;
    const normalizedFilePath = activeFilePath.replace(/\\/g, '/').toLowerCase();
    const handleBranchChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ rootPath?: string } | undefined>).detail;
      const root = (detail?.rootPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (!root) return;
      if (normalizedFilePath === root || normalizedFilePath.startsWith(`${root}/`)) {
        setReloadToken((prev) => prev + 1);
      }
    };
    window.addEventListener('workbench:git-branch-changed', handleBranchChanged);
    return () => {
      window.removeEventListener('workbench:git-branch-changed', handleBranchChanged);
    };
  }, [activeFilePath, selected]);

  // Remap ALL matching open tabs (including background tabs & preserved drafts) on rename.
  useEffect(() => {
    if (tabs.length === 0) return undefined;
    const handleFileRenamed = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          nodeId?: string;
          oldPath?: string;
          newPath?: string;
          type?: 'file' | 'directory';
        } | undefined>
      ).detail;
      if (!detail?.oldPath || !detail?.newPath) return;
      if (normalizePeerId(detail.nodeId, selfPeerId) !== resolvedNodeId) return;
      const renameType = detail.type === 'directory' ? 'directory' : 'file';

      updateNodeState(resolvedNodeId, (prev) => {
        let changed = false;
        const mappedTabs: WorkspaceFileTab[] = [];
        for (const tab of prev.tabs) {
          const nextPath = remapWorkspaceFilePath(
            tab.filePath,
            detail.oldPath!,
            detail.newPath!,
            renameType,
          );
          if (nextPath && nextPath !== tab.filePath) {
            changed = true;
            const remapped: WorkspaceFileTab = {
              ...tab,
              filePath: nextPath,
              fileName: extractFileName(nextPath),
              line: undefined,
            };
            const duplicateIdx = mappedTabs.findIndex((existing) =>
              tabsMatchPath(existing.filePath, remapped.filePath),
            );
            if (duplicateIdx >= 0) {
              mappedTabs[duplicateIdx] = remapped;
            } else {
              mappedTabs.push(remapped);
            }
          } else {
            const duplicateIdx = mappedTabs.findIndex((existing) =>
              tabsMatchPath(existing.filePath, tab.filePath),
            );
            if (duplicateIdx < 0) {
              mappedTabs.push(tab);
            }
          }
        }
        if (!changed) return prev;

        let nextActivePath = prev.activeTabPath;
        if (nextActivePath) {
          const remappedActive = remapWorkspaceFilePath(
            nextActivePath,
            detail.oldPath!,
            detail.newPath!,
            renameType,
          );
          if (remappedActive) {
            nextActivePath = remappedActive;
          }
        }
        return {
          tabs: mappedTabs,
          activeTabPath: nextActivePath,
        };
      });
    };
    window.addEventListener('workbench:file-renamed', handleFileRenamed);
    return () => {
      window.removeEventListener('workbench:file-renamed', handleFileRenamed);
    };
  }, [resolvedNodeId, selfPeerId, tabs.length, updateNodeState]);

  const handleFileWatchChanged = useCallback(() => {
    setReloadToken((prev) => prev + 1);
  }, []);

  const handleEditorFileChanged = useCallback(
    (nextFilePath: string, nextNodeId: string, nextLine?: number) => {
      if (nextNodeId !== resolvedNodeId) return;
      const seq = nextAccessSeq();
      updateNodeState(nextNodeId, (prev) => {
        const currentActive = prev.tabs.find((tab) => tabsMatchPath(tab.filePath, prev.activeTabPath));
        return upsertNodeFileTab(
          prev,
          {
            filePath: nextFilePath,
            fileName: extractFileName(nextFilePath),
            projectId: currentActive?.projectId,
            projectPath: currentActive?.projectPath,
            nodeId: nextNodeId,
            line: nextLine,
            diffInfo: null,
            returnTo: currentActive?.returnTo,
            fromEditorSync: true,
          },
          nextNodeId,
          seq,
        );
      });
    },
    [nextAccessSeq, resolvedNodeId, updateNodeState],
  );

  // Independent single-file watcher: stays active even when the left sidebar file tree is collapsed (`paths: []`).
  const watchedFiles = useMemo(
    () => (activeFilePath ? [activeFilePath] : []),
    [activeFilePath],
  );
  useNodeFileTreeWatch({
    nodeId: resolvedNodeId,
    selfPeerId,
    paths: [],
    files: watchedFiles,
    onChange: handleFileWatchChanged,
  });

  const handleSelectTab = useCallback(
    (targetPath: string) => {
      const seq = nextAccessSeq();
      updateNodeState(resolvedNodeId, (prev) => {
        const target = prev.tabs.find((tab) => tabsMatchPath(tab.filePath, targetPath));
        if (!target) return prev;
        return {
          tabs: prev.tabs.map((tab) =>
            tabsMatchPath(tab.filePath, target.filePath)
              ? { ...tab, lastAccessedSeq: seq }
              : tab,
          ),
          activeTabPath: target.filePath,
        };
      });
    },
    [nextAccessSeq, resolvedNodeId, updateNodeState],
  );

  const handleCloseTab = useCallback(
    (targetPath: string) => {
      updateNodeState(resolvedNodeId, (prev) => {
        const index = prev.tabs.findIndex((tab) => tabsMatchPath(tab.filePath, targetPath));
        if (index < 0) return prev;
        const nextTabs = prev.tabs.filter((_, idx) => idx !== index);
        if (nextTabs.length === 0) {
          return { tabs: [], activeTabPath: null };
        }
        const closedWasActive = tabsMatchPath(prev.activeTabPath, targetPath);
        const nextActive = closedWasActive
          ? nextTabs[Math.min(index, nextTabs.length - 1)]?.filePath ?? null
          : prev.activeTabPath;
        return { tabs: nextTabs, activeTabPath: nextActive };
      });
    },
    [resolvedNodeId, updateNodeState],
  );

  const handleCloseOtherTabs = useCallback(
    (keepPath: string) => {
      updateNodeState(resolvedNodeId, (prev) => {
        const kept = prev.tabs.find((tab) => tabsMatchPath(tab.filePath, keepPath));
        if (!kept) return prev;
        return { tabs: [kept], activeTabPath: kept.filePath };
      });
    },
    [resolvedNodeId, updateNodeState],
  );

  const handleCloseTabsToRight = useCallback(
    (anchorPath: string) => {
      updateNodeState(resolvedNodeId, (prev) => {
        const anchorIndex = prev.tabs.findIndex((tab) => tabsMatchPath(tab.filePath, anchorPath));
        if (anchorIndex < 0 || anchorIndex >= prev.tabs.length - 1) return prev;
        const nextTabs = prev.tabs.slice(0, anchorIndex + 1);
        const activeStillOpen = nextTabs.some((tab) => tabsMatchPath(tab.filePath, prev.activeTabPath));
        return {
          tabs: nextTabs,
          activeTabPath: activeStillOpen ? prev.activeTabPath : nextTabs[anchorIndex].filePath,
        };
      });
    },
    [resolvedNodeId, updateNodeState],
  );

  const handleCopyTabPath = useCallback((targetPath: string) => {
    if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
      return;
    }
    void navigator.clipboard.writeText(targetPath).catch(() => {
      // Ignore clipboard denials in restricted contexts.
    });
  }, []);

  const handleLocateTabInTree = useCallback(
    (targetPath: string) => {
      requestRevealFileInTree({
        filePath: targetPath,
        nodeId: resolvedNodeId,
      });
    },
    [resolvedNodeId],
  );

  const handleDraftChange = useCallback(
    (info: { filePath: string; nodeId: string; draft: string | null; isDirty: boolean }) => {
      if (info.nodeId !== resolvedNodeId) return;
      updateNodeState(resolvedNodeId, (prev) => {
        let matched = false;
        const nextTabs = prev.tabs.map((tab) => {
          if (!tabsMatchPath(tab.filePath, info.filePath)) return tab;
          matched = true;
          if (tab.draft === info.draft && tab.isDirty === info.isDirty) return tab;
          return { ...tab, draft: info.draft, isDirty: info.isDirty };
        });
        return matched ? { ...prev, tabs: nextTabs } : prev;
      });
    },
    [resolvedNodeId, updateNodeState],
  );

  const handleSaved = useCallback(
    (info: { filePath: string; nodeId: string; content: string }) => {
      if (info.nodeId !== resolvedNodeId) return;
      updateNodeState(resolvedNodeId, (prev) => {
        let changed = false;
        const nextTabs = prev.tabs.map((tab) => {
          if (!tabsMatchPath(tab.filePath, info.filePath)) return tab;
          // Preserve newer in-memory drafts edited while an earlier save was still in flight.
          if (tab.isDirty && tab.draft === info.content) {
            changed = true;
            return { ...tab, draft: null, isDirty: false };
          }
          return tab;
        });
        return changed ? { ...prev, tabs: nextTabs } : prev;
      });
    },
    [resolvedNodeId, updateNodeState],
  );

  const handleViewModeChange = useCallback(
    (info: { filePath: string; nodeId: string; mode: TabViewMode }) => {
      if (info.nodeId !== resolvedNodeId) return;
      updateNodeState(resolvedNodeId, (prev) => {
        let matched = false;
        const nextTabs = prev.tabs.map((tab) => {
          if (!tabsMatchPath(tab.filePath, info.filePath)) return tab;
          matched = true;
          if (tab.viewMode === info.mode) return tab;
          return { ...tab, viewMode: info.mode };
        });
        return matched ? { ...prev, tabs: nextTabs } : prev;
      });
    },
    [resolvedNodeId, updateNodeState],
  );

  const handleBack = useCallback(() => {
    if (!returnTarget || !activeTab) return;
    const target = returnTarget;
    const currentPath = activeTab.filePath;
    updateNodeState(resolvedNodeId, (prev) => ({
      ...prev,
      tabs: prev.tabs.map((tab) =>
        tabsMatchPath(tab.filePath, currentPath) ? { ...tab, returnTo: null } : tab,
      ),
    }));
    onReturnToSource?.(target);
  }, [activeTab, onReturnToSource, resolvedNodeId, returnTarget, updateNodeState]);

  const viewerFile = useMemo(() => {
    if (!activeTab?.filePath) return null;
    return {
      name: activeTab.fileName || extractFileName(activeTab.filePath),
      path: activeTab.filePath,
      projectName: activeTab.projectId,
      nodeId: resolvedNodeId,
      nodeName: resolvedNodeName,
      ...(activeTab.diffInfo ? { diffInfo: activeTab.diffInfo } : {}),
    };
  }, [activeTab, resolvedNodeId, resolvedNodeName]);

  const remoteNodeInfo = useMemo(
    () =>
      isRemote
        ? { id: resolvedNodeId, name: resolvedNodeName }
        : null,
    [isRemote, resolvedNodeId, resolvedNodeName],
  );

  const tabItems = useMemo(
    () =>
      tabs.map((tab) => ({
        filePath: tab.filePath,
        fileName: tab.fileName,
        isDirty: tab.isDirty,
      })),
    [tabs],
  );

  if (!viewerFile || !activeTab) return null;

  return (
    <div
      hidden={!selected}
      data-testid={selected ? 'files-workspace-view' : undefined}
      data-file-path={viewerFile.path}
      data-node-id={resolvedNodeId}
      className="flex h-full w-full flex-col overflow-hidden bg-[var(--surface-chat)]"
    >
      <FileWorkspaceTabBar
        tabs={tabItems}
        activeTabPath={activeTab.filePath}
        onSelectTab={handleSelectTab}
        onCloseTab={handleCloseTab}
        onCloseOtherTabs={handleCloseOtherTabs}
        onCloseTabsToRight={handleCloseTabsToRight}
        onCopyTabPath={handleCopyTabPath}
        onLocateTabInTree={handleLocateTabInTree}
      />
      <div className="min-h-0 flex-1 overflow-hidden">
        <FileReadOnlyViewer
          file={viewerFile}
          nodeId={resolvedNodeId}
          nodeName={resolvedNodeName}
          remoteNode={remoteNodeInfo}
          backLabel={returnTarget?.label ?? null}
          onBack={returnTarget ? handleBack : undefined}
          reloadToken={reloadToken}
          primaryEditor
          initialViewMode={activeTab.viewMode}
          onViewModeChange={handleViewModeChange}
          draftContent={activeTab.draft}
          onDraftChange={handleDraftChange}
          onSaved={handleSaved}
          isActive={selected && isActive}
          requestId={activeTab.requestId}
          targetLine={activeTab.fromEditorSync ? undefined : activeTab.line}
          onEditorFileChanged={handleEditorFileChanged}
        />
      </div>
    </div>
  );
}

export default memo(FilesWorkspaceView);

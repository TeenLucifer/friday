import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { FolderOpen } from 'lucide-react';

import { FileReadOnlyViewer } from '@/modules/code-editor';
import { useNodeFileTreeWatch } from '@/modules/file-tree';
import { useNodes } from '@/modules/nodes';
import {
  consumePendingWorkspaceFileRequest,
  FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT,
  peekPendingWorkspaceFileRequest,
  publishActiveWorkspaceFile,
  type OpenWorkspaceFileRequest,
  type WorkspaceFileReturnTarget,
} from '@/modules/project-workspace/filesWorkspaceNav';
import {
  useEditorTerminalSync,
  type EditorSyncState,
} from '@/modules/project-workspace/hooks/useEditorTerminalSync';
import { isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';

function extractFileName(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean || '文件';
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

export type FilesWorkspaceViewProps = {
  onReturnToSource?: (target: WorkspaceFileReturnTarget) => void;
};

/**
 * Unified read-only Files page (`FRIDAY v3.5.0`):
 * Hosts `FileReadOnlyViewer`, independent single-file `useNodeFileTreeWatch` (works even when the left tree is collapsed),
 * and bidirectional Neovim / Vim fallback sync via `useEditorTerminalSync`.
 */
function FilesWorkspaceView({ onReturnToSource }: FilesWorkspaceViewProps) {
  const { nodes, activeNodeId, selfPeerId, getNodeLabel } = useNodes();
  // StrictMode-safe initialization: only pure `peek` during render; consume after commit by requestId in useEffect.
  const [activeRequest, setActiveRequest] = useState<OpenWorkspaceFileRequest | null>(
    () => peekPendingWorkspaceFileRequest(),
  );
  const [returnTarget, setReturnTarget] = useState<WorkspaceFileReturnTarget | null>(
    () => peekPendingWorkspaceFileRequest()?.returnTo ?? null,
  );
  const [reloadToken, setReloadToken] = useState(0);

  // Confirm consumption of the initial pending request after mount commit (never drops on StrictMode double-init).
  useEffect(() => {
    const pending = peekPendingWorkspaceFileRequest();
    if (!pending) return;
    if (!activeRequest || pending.requestId !== activeRequest.requestId) {
      setActiveRequest(pending);
      if (pending.returnTo) {
        setReturnTarget(pending.returnTo);
      }
    }
    consumePendingWorkspaceFileRequest(pending.requestId);
  }, [activeRequest]);

  // Listen for all cross-module file opens routed into the single Files workspace view.
  useEffect(() => {
    const handleOpenFile = (event: Event) => {
      const detail = (event as CustomEvent<OpenWorkspaceFileRequest | undefined>).detail;
      if (!detail?.filePath) return;
      consumePendingWorkspaceFileRequest(detail.requestId);
      setActiveRequest(detail);
      if (detail.returnTo) {
        setReturnTarget(detail.returnTo);
      }
    };
    window.addEventListener(FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT, handleOpenFile);
    return () => window.removeEventListener(FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT, handleOpenFile);
  }, []);

  const activeFilePath = activeRequest?.filePath ?? null;
  const resolvedNodeId = normalizePeerId(activeRequest?.nodeId ?? activeNodeId, selfPeerId);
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

  // Broadcast active file to left sidebar tree so it auto-switches node, expands ancestors, and highlights the file.
  useEffect(() => {
    if (!activeFilePath) {
      publishActiveWorkspaceFile(null);
      return;
    }
    publishActiveWorkspaceFile({
      filePath: activeFilePath,
      nodeId: resolvedNodeId,
    });
  }, [activeFilePath, resolvedNodeId]);

  // Reload preview on Git branch switch & remap open file path on rename inside the tree.
  useEffect(() => {
    if (!activeFilePath) return undefined;
    const normalizedFilePath = activeFilePath.replace(/\\/g, '/').toLowerCase();
    const handleBranchChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ rootPath?: string } | undefined>).detail;
      const root = (detail?.rootPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (!root) return;
      if (normalizedFilePath === root || normalizedFilePath.startsWith(`${root}/`)) {
        setReloadToken((prev) => prev + 1);
      }
    };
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
      const nextPath = remapWorkspaceFilePath(
        activeFilePath,
        detail.oldPath,
        detail.newPath,
        detail.type === 'directory' ? 'directory' : 'file',
      );
      if (!nextPath || nextPath === activeFilePath) return;
      setActiveRequest((prev) =>
        prev
          ? { ...prev, filePath: nextPath, fileName: extractFileName(nextPath) }
          : prev,
      );
    };
    window.addEventListener('workbench:git-branch-changed', handleBranchChanged);
    window.addEventListener('workbench:file-renamed', handleFileRenamed);
    return () => {
      window.removeEventListener('workbench:git-branch-changed', handleBranchChanged);
      window.removeEventListener('workbench:file-renamed', handleFileRenamed);
    };
  }, [activeFilePath, resolvedNodeId, selfPeerId]);

  const handleRequestReload = useCallback(() => {
    setReloadToken((prev) => prev + 1);
  }, []);

  const handleEditorFileChanged = useCallback(
    (nextFilePath: string, nextNodeId: string, nextLine?: number) => {
      setActiveRequest((prev) => ({
        filePath: nextFilePath,
        fileName: extractFileName(nextFilePath),
        projectId: prev?.projectId,
        projectPath: prev?.projectPath,
        nodeId: nextNodeId,
        line: nextLine,
        diffInfo: null,
        fromEditorSync: true,
      }));
    },
    [],
  );

  const {
    syncState,
    openInTerminal,
    toggleFollow,
    notifyFileLoaded,
    shouldSuppressWatchReload,
  } = useEditorTerminalSync({
    nodeId: resolvedNodeId,
    selfPeerId,
    activeFilePath,
    onRequestReload: handleRequestReload,
    onEditorFileChanged: handleEditorFileChanged,
  });

  // Independent single-file watcher: stays active even when the left sidebar file tree is collapsed (`paths: []`).
  const watchedFiles = useMemo(
    () => (activeFilePath ? [activeFilePath] : []),
    [activeFilePath],
  );
  const handleFileWatchChanged = useCallback(
    (changedPaths: string[]) => {
      if (!activeFilePath) return;
      if (shouldSuppressWatchReload(changedPaths, activeFilePath)) return;
      setReloadToken((prev) => prev + 1);
    },
    [activeFilePath, shouldSuppressWatchReload],
  );

  useNodeFileTreeWatch({
    nodeId: resolvedNodeId,
    selfPeerId,
    paths: [],
    files: watchedFiles,
    onChange: handleFileWatchChanged,
  });

  const handleLoaded = useCallback(
    (info: { filePath: string; fileRev: string | null; lineCount: number }) => {
      notifyFileLoaded({ filePath: info.filePath, fileRev: info.fileRev });
    },
    [notifyFileLoaded],
  );

  const handleBack = useCallback(() => {
    if (!returnTarget) return;
    const target = returnTarget;
    setReturnTarget(null);
    onReturnToSource?.(target);
  }, [onReturnToSource, returnTarget]);

  const effectiveSyncState = useMemo<EditorSyncState>(() => {
    if (syncState.activeLine !== null || !activeRequest?.line) {
      return syncState;
    }
    return {
      ...syncState,
      activeLine: activeRequest.line,
      activeFilePath: activeRequest.filePath,
    };
  }, [activeRequest?.filePath, activeRequest?.line, syncState]);

  const viewerFile = useMemo(() => {
    if (!activeRequest?.filePath) return null;
    return {
      name: activeRequest.fileName || extractFileName(activeRequest.filePath),
      path: activeRequest.filePath,
      projectName: activeRequest.projectId,
      nodeId: resolvedNodeId,
      nodeName: resolvedNodeName,
      ...(activeRequest.diffInfo ? { diffInfo: activeRequest.diffInfo } : {}),
    };
  }, [activeRequest, resolvedNodeId, resolvedNodeName]);

  const remoteNodeInfo = useMemo(
    () =>
      isRemote
        ? { id: resolvedNodeId, name: resolvedNodeName }
        : null,
    [isRemote, resolvedNodeId, resolvedNodeName],
  );

  if (!viewerFile) {
    return (
      <div
        data-testid="files-workspace-empty"
        className="flex h-full w-full flex-col items-center justify-center gap-3 bg-[var(--surface-chat)] px-6 text-center text-muted-foreground"
      >
        <FolderOpen className="h-9 w-9 text-muted-foreground/45" aria-hidden />
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">选择一个文件开始阅读</p>
          <p className="text-xs text-muted-foreground">
            从左侧文件树浏览当前节点工作台目录，或通过 ⌘K 搜索任意文件
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="files-workspace-view"
      data-file-path={viewerFile.path}
      data-node-id={resolvedNodeId}
      className="h-full w-full overflow-hidden bg-[var(--surface-chat)]"
    >
      <FileReadOnlyViewer
        file={viewerFile}
        nodeId={resolvedNodeId}
        nodeName={resolvedNodeName}
        remoteNode={remoteNodeInfo}
        backLabel={returnTarget?.label ?? null}
        onBack={returnTarget ? handleBack : undefined}
        reloadToken={reloadToken}
        onLoaded={handleLoaded}
        syncState={effectiveSyncState}
        onToggleFollow={toggleFollow}
        onOpenInTerminal={openInTerminal}
      />
    </div>
  );
}

export default memo(FilesWorkspaceView);

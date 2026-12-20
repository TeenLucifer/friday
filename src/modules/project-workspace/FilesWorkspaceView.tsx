import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { FolderOpen } from 'lucide-react';

import { FileReadOnlyViewer } from '@/modules/code-editor';
import { requestRevealFileInTree, useNodeFileTreeWatch } from '@/modules/file-tree';
import { useNodes } from '@/modules/nodes';
import {
  consumePendingWorkspaceFileRequest,
  FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT,
  peekPendingWorkspaceFileRequest,
  publishActiveWorkspaceFile,
  type OpenWorkspaceFileRequest,
  type WorkspaceFileReturnTarget,
} from '@/modules/project-workspace/filesWorkspaceNav';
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

type FilesWorkspaceViewProps = {
  isActive?: boolean;
  onReturnToSource?: (target: WorkspaceFileReturnTarget) => void;
};

/* The Files dock keeps this viewer mounted across panel switches and owns tree navigation. */
function FilesWorkspaceView({ onReturnToSource, isActive = true }: FilesWorkspaceViewProps) {
  const { activeNodeId, selfPeerId, nodes, setActiveNodeId, getNodeLabel } = useNodes();
  const selected = normalizePeerId(activeNodeId, selfPeerId);
  // Keep each node's last explicit open mounted, including when the next node has no file.
  const [requests, setRequests] = useState(() => new Map<string, OpenWorkspaceFileRequest>());

  useEffect(() => {
    if (!selfPeerId) return;
    const open = (request: OpenWorkspaceFileRequest) => {
      const node = normalizePeerId(request.nodeId || selected, selfPeerId);
      consumePendingWorkspaceFileRequest(request.requestId);
      if (request.nodeId && !request.fromEditorSync) setActiveNodeId(node);
      if (isRemoteNode(node, selfPeerId) && !nodes.some((candidate) => candidate.id === node && candidate.status === 'online')) return;
      setRequests((prev) => {
        const previous = prev.get(node);
        return new Map(prev).set(node, {
          ...request, nodeId: node, returnTo: request.returnTo ?? previous?.returnTo,
        });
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
  }, [nodes, selected, selfPeerId, setActiveNodeId]);

  const update = useCallback((nodeId: string, change: (previous: OpenWorkspaceFileRequest) => OpenWorkspaceFileRequest) => {
    setRequests((prev) => {
      const current = prev.get(nodeId);
      return current ? new Map(prev).set(nodeId, change(current)) : prev;
    });
  }, []);
  const offline = isRemoteNode(selected, selfPeerId) && !nodes.some((node) => node.id === selected && node.status === 'online');
  const activeRequestForSelected = !offline ? requests.get(selected) : undefined;
  const filePath = activeRequestForSelected?.filePath;
  const activeRequestId = activeRequestForSelected?.requestId;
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
      {Array.from(requests, ([node, request]) => (
        <NodeFileView
          key={node}
          resolvedNodeId={node}
          activeRequest={request}
          selected={node === selected && !offline}
          isActive={isActive}
          update={update}
          onReturnToSource={onReturnToSource}
        />
      ))}
    </>
  );
}

function NodeFileView({
  resolvedNodeId, activeRequest, isActive, selected, update, onReturnToSource,
}: FilesWorkspaceViewProps & {
  resolvedNodeId: string;
  activeRequest: OpenWorkspaceFileRequest;
  selected: boolean;
  update: (node: string, change: (previous: OpenWorkspaceFileRequest) => OpenWorkspaceFileRequest) => void;
}) {
  const { nodes, selfPeerId, getNodeLabel } = useNodes();
  const activeFilePath = activeRequest.filePath;
  const returnTarget = activeRequest.returnTo;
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

  // Reload preview on Git branch switch & remap open file path on rename inside the tree.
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
      update(resolvedNodeId, (prev) => ({
        ...prev, filePath: nextPath, fileName: extractFileName(nextPath), line: undefined,
      }));
    };
    window.addEventListener('workbench:git-branch-changed', handleBranchChanged);
    window.addEventListener('workbench:file-renamed', handleFileRenamed);
    return () => {
      window.removeEventListener('workbench:git-branch-changed', handleBranchChanged);
      window.removeEventListener('workbench:file-renamed', handleFileRenamed);
    };
  }, [activeFilePath, resolvedNodeId, selected, selfPeerId, update]);

  const handleFileWatchChanged = useCallback(() => {
    setReloadToken((prev) => prev + 1);
  }, []);

  const handleEditorFileChanged = useCallback(
    (nextFilePath: string, nextNodeId: string, nextLine?: number) => {
      if (nextNodeId !== resolvedNodeId) return;
      update(nextNodeId, (prev) => ({
        returnTo: prev.returnTo,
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
    [resolvedNodeId, update],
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

  const handleBack = useCallback(() => {
    if (!returnTarget) return;
    const target = returnTarget;
    update(resolvedNodeId, (prev) => ({ ...prev, returnTo: null }));
    onReturnToSource?.(target);
  }, [onReturnToSource, resolvedNodeId, returnTarget, update]);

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

  if (!viewerFile) return null;

  return (
    <div
      hidden={!selected}
      data-testid={selected ? 'files-workspace-view' : undefined}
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
        primaryEditor
        isActive={selected && isActive}
        requestId={activeRequest?.requestId}
        targetLine={activeRequest?.fromEditorSync ? undefined : activeRequest?.line}
        onEditorFileChanged={handleEditorFileChanged}
      />
    </div>
  );
}

export default memo(FilesWorkspaceView);

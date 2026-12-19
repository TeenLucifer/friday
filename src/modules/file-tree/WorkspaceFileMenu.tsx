import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useFileTreeOperations } from '@/modules/file-tree/hooks/useFileTreeOperations';
import { useFileTreeUpload } from '@/modules/file-tree/hooks/useFileTreeUpload';
import { api, readApiErrorMessage } from '@/shared/api';
import { getCurrentSelfPeerId, isRemoteNode } from '@/shared/nodeRouting';
import type { FileTreeNode, Project, WorkspaceFileClipboard, WorkspaceFileMenuTarget } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';
import { copyTextToClipboard } from '@/shared/utils';

function getRevealInFileManagerLabel(type: 'file' | 'directory'): string {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  const platformHint = `${nav?.platform ?? ''} ${nav?.userAgent ?? ''}`;
  if (/mac/i.test(platformHint)) {
    return type === 'file' ? '在 Finder 中显示' : '在 Finder 中打开';
  }
  if (/win/i.test(platformHint)) {
    return type === 'file' ? '在资源管理器中显示' : '在资源管理器中打开';
  }
  return type === 'file' ? '在文件管理器中显示' : '在文件管理器中打开';
}

function isHtmlPreviewableFilename(name: string): boolean {
  return /\.html?$/i.test(name.trim());
}

/** Used by the sidebar's VS Code tree to reuse workspace file operations and their confirmations. */
export function WorkspaceFileMenu({ target, nodeId, uploadRootPath, onClose, onRefresh, onOpenSessions, onRenameProject, onRemoveProject, onCollapseAll, onLocateInTree, clipboard, onCopyFile }: {
  target: WorkspaceFileMenuTarget;
  nodeId?: string;
  uploadRootPath?: string;
  onClose: () => void;
  onRefresh: () => void;
  onOpenFile?: (path: string) => void;
  onOpenSessions?: (project: Project) => void;
  onRenameProject?: (project: Project) => void;
  onRemoveProject?: (project: Project) => void;
  onCollapseAll: () => void;
  onLocateInTree?: (path: string, type: 'file' | 'directory') => void;
  clipboard: WorkspaceFileClipboard | null;
  onCopyFile: (file: WorkspaceFileClipboard) => void;
}) {
  const { t } = useTranslation('sidebar');
  // Keep the operation dialog mounted after the context menu itself closes.
  const [menuOpen, setMenuOpen] = useState(true);
  // Existing operation hooks report validation/API errors through their toast callback.
  const [error, setError] = useState<string | null>(null);
  // Pasting chooses a destination name before uploading bytes and never overwrites an existing file.
  const [pasteName, setPasteName] = useState<string | null>(null);
  const failed = useRef(false);
  const menu = useRef<HTMLDivElement>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const refresh = () => { onRefresh(); onClose(); };
  const showToast = (message: string, type: 'success' | 'error') => {
    if (type === 'error') { failed.current = true; setError(message); }
  };
  const operations = useFileTreeOperations({ selectedProject: target.project, nodeId, onRefresh: refresh, showToast });
  const upload = useFileTreeUpload({ selectedProject: target.project, nodeId, uploadRootPath, onRefresh: refresh, showToast });
  const busy = operations.operationLoading || upload.operationLoading;
  const editing = operations.isCreating || Boolean(operations.renamingItem) || pasteName !== null;
  const deleting = operations.deleteConfirmation.isOpen;
  const finish = (action: () => void) => { action(); onClose(); };
  const start = (action: () => void) => { setMenuOpen(false); setError(null); action(); };
  const selfPeerId = getCurrentSelfPeerId();
  const isRemote = isRemoteNode(nodeId, selfPeerId);
  const canPreviewHtmlInBrowser = Boolean(
    target.project && target.item.type === 'file' && isHtmlPreviewableFilename(target.item.name),
  );
  const revealLabel = getRevealInFileManagerLabel(target.item.type);
  const revealInSystemFileManager = async () => {
    setMenuOpen(false);
    setError(null);
    try {
      const response = await api.fileTree.revealInFileManager({
        path: target.item.path,
        type: target.item.type,
        ...(target.project?.projectId ? { projectId: target.project.projectId } : {}),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        setError(readApiErrorMessage(body) || '无法打开系统文件管理器');
        return;
      }
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法打开系统文件管理器');
    }
  };
  const openHtmlInBrowser = () => {
    if (!target.project) return;
    const url = api.fileTree.getHtmlPreviewUrl(
      target.project.projectId,
      target.item.path,
      isRemote ? nodeId : undefined,
    );
    window.open(url, '_blank', 'noopener,noreferrer');
    onClose();
  };
  const parentPath = target.item.type === 'directory' ? target.item.path : target.item.path.replace(/[\\/][^\\/]+$/, '');
  const root = (target.project?.fullPath || target.project?.path || '').replace(/\\/g, '/').replace(/\/$/, '');
  const relativePath = target.item.path.replace(/\\/g, '/').slice(root.length).replace(/^\//, '') || '.';
  const download = async () => {
    failed.current = false;
    setMenuOpen(false);
    try {
      let item = target.item;
      if (item.type === 'directory' && target.project) {
        const response = nodeId
          ? await api.getFiles(target.project.projectId, {}, nodeId)
          : await api.getFiles(target.project.projectId);
        if (!response.ok) throw new Error(t('explorer.downloadFailed'));
        const nodes = await response.json() as FileTreeNode[];
        const normalize = (path: string) => path.replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
        const find = (entries: FileTreeNode[]): FileTreeNode | undefined => {
          for (const entry of entries) {
            if (normalize(entry.path) === normalize(item.path)) return entry;
            const match = entry.children && find(entry.children);
            if (match) return match;
          }
        };
        const directory = normalize(item.path) === normalize(root) ? { ...item, children: nodes } : find(nodes);
        if (!directory) throw new Error(t('explorer.downloadFailed'));
        item = directory;
      }
      await operations.handleDownload(item);
      if (!failed.current) onClose();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) onClose(); };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault(); event.stopPropagation();
        const buttons = [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') || [])];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      }
    };
    menu.current?.querySelector('button')?.focus();
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', keydown, true);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', keydown, true); };
  }, [menuOpen, onClose]);
  const entryClass =
    'flex h-7 w-full items-center rounded-md px-2.5 text-left text-xs text-popover-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:outline-none';
  const paste = async () => {
    if (!clipboard || !target.project || !pasteName) return;
    if (pasteName === '.' || pasteName === '..' || /[\\/:*?"<>|]/.test(pasteName)) { setError(t('explorer.invalidName')); return; }
    try {
      const listing = nodeId
        ? await api.browseFilesystem(parentPath, true, nodeId)
        : await api.browseFilesystem(parentPath, true);
      const entries = await listing.json();
      if (!listing.ok) throw new Error(entries.error || t('explorer.copyFailed'));
      if (entries.suggestions.some((entry: { name: string }) => entry.name.toLowerCase() === pasteName.toLowerCase())) throw new Error(t('explorer.alreadyExists'));
      const response = nodeId
        ? await api.readFileBlob(clipboard.projectId, clipboard.path, {}, nodeId)
        : await api.readFileBlob(clipboard.projectId, clipboard.path);
      if (!response.ok) throw new Error(t('explorer.copyFailed'));
      const blob = await response.blob();
      await upload.uploadFiles([new File([blob], pasteName, { type: blob.type })], parentPath);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const confirm = () => {
    setError(null);
    if (pasteName !== null) void paste();
    else if (deleting) void operations.handleConfirmDelete();
    else if (operations.isCreating) void operations.handleConfirmCreate();
    else void operations.handleConfirmRename();
  };
  return <>
    {menuOpen && createPortal(<div ref={menu} data-escape-layer role="menu" className="fixed z-[9600] max-h-[80vh] w-56 overflow-y-auto rounded-lg border border-border/80 bg-popover p-1 text-popover-foreground shadow-xl"
      style={{ left: Math.max(8, Math.min(target.x, window.innerWidth - 232)), top: Math.max(8, Math.min(target.y, window.innerHeight - 340)) }}>
      {target.isProjectRoot && target.project && onOpenSessions && <button role="menuitem" className={entryClass} onClick={() => finish(() => onOpenSessions(target.project!))}>{t('sessions.title')}</button>}
      {target.project && <>
        <button role="menuitem" className={entryClass} onClick={() => start(() => operations.handleStartCreate(parentPath, 'file'))}>{t('explorer.newFile')}</button>
        <button role="menuitem" className={entryClass} onClick={() => start(() => operations.handleStartCreate(parentPath, 'directory'))}>{t('explorer.newFolder')}</button>
        <button role="menuitem" className={entryClass} onClick={() => start(() => uploadInput.current?.click())}>{t('explorer.upload')}</button>
        <div className="my-1 border-t border-border/70" role="separator" />
      </>}
      {target.project && target.item.type === 'file' && <button role="menuitem" className={entryClass} onClick={() => finish(() => onCopyFile({ projectId: target.project!.projectId, path: target.item.path, name: target.item.name }))}>{t('explorer.copyFile')}</button>}
      {target.project && clipboard && <button role="menuitem" className={entryClass} onClick={() => start(() => {
        const dot = clipboard.name.lastIndexOf('.');
        setPasteName(dot > 0 ? `${clipboard.name.slice(0, dot)} copy${clipboard.name.slice(dot)}` : `${clipboard.name} copy`);
      })}>{t('explorer.pasteFile')}</button>}
      <button role="menuitem" className={entryClass} onClick={() => finish(() => { void copyTextToClipboard(target.item.path); })}>{t('actions.copyPath')}</button>
      {target.project && <button role="menuitem" className={entryClass} onClick={() => finish(() => { void copyTextToClipboard(relativePath); })}>{t('explorer.copyRelativePath')}</button>}
      {onLocateInTree && (
        <button
          role="menuitem"
          data-testid="workspace-menu-locate-in-tree"
          className={entryClass}
          onClick={() => finish(() => onLocateInTree(target.item.path, target.item.type))}
        >
          在文件树中定位
        </button>
      )}
      {!isRemote && (
        <button
          role="menuitem"
          data-testid="workspace-menu-reveal-os"
          className={entryClass}
          onClick={() => void revealInSystemFileManager()}
        >
          {revealLabel}
        </button>
      )}
      {canPreviewHtmlInBrowser && (
        <button
          role="menuitem"
          data-testid="workspace-menu-preview-html-browser"
          className={entryClass}
          onClick={openHtmlInBrowser}
        >
          在浏览器中预览
        </button>
      )}
      {target.project && <button role="menuitem" className={entryClass} onClick={() => void download()}>{t('explorer.download')}</button>}
      <div className="my-1 border-t border-border/70" role="separator" />
      {target.isProjectRoot && target.project ? <>
        {onRenameProject && <button role="menuitem" className={entryClass} onClick={() => finish(() => onRenameProject(target.project!))}>{t('explorer.renameDisplayName')}</button>}
        {onRemoveProject && <button role="menuitem" className={`${entryClass} text-destructive hover:bg-destructive/10 hover:text-destructive`} onClick={() => finish(() => onRemoveProject(target.project!))}>{t('projects.deleteProject')}</button>}
      </> : target.project && <>
        <button role="menuitem" className={entryClass} onClick={() => start(() => operations.handleStartRename(target.item))}>{t('explorer.rename')}</button>
        <button role="menuitem" className={`${entryClass} text-destructive hover:bg-destructive/10 hover:text-destructive`} onClick={() => start(() => operations.handleStartDelete(target.item))}>{t('explorer.delete')}</button>
      </>}
      <button role="menuitem" className={entryClass} onClick={() => finish(onCollapseAll)}>{t('actions.collapseAll')}</button>
    </div>, document.body)}
    <input ref={uploadInput} type="file" multiple hidden onChange={(event) => { if (event.target.files?.length) void upload.uploadFiles([...event.target.files], parentPath); }} />
    <Dialog open={!menuOpen && (editing || deleting || Boolean(error) || busy)} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-sm">
        <DialogTitle>{t(deleting ? 'explorer.delete' : pasteName !== null ? 'explorer.pasteFile' : operations.isCreating ? operations.newItemType === 'file' ? 'explorer.newFile' : 'explorer.newFolder' : editing ? 'explorer.rename' : 'explorer.fileOperation')}</DialogTitle>
        {deleting ? <p className="break-words text-sm">{t('explorer.deleteWarning', { name: target.item.name })}</p> : editing && <Input autoFocus
          aria-label={t('explorer.name')} value={pasteName ?? (operations.isCreating ? operations.newItemName : operations.renameValue)}
          onChange={(event) => pasteName !== null ? setPasteName(event.target.value) : operations.isCreating ? operations.setNewItemName(event.target.value) : operations.setRenameValue(event.target.value)}
          onKeyDown={(event) => { event.stopPropagation(); if (event.key === 'Enter') { event.preventDefault(); confirm(); } }} />}
        {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        <div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose} disabled={busy}>{t('actions.cancel')}</Button>
          {(editing || deleting) && <Button variant={deleting ? 'destructive' : 'default'} onClick={confirm} disabled={busy}>{t(deleting ? 'explorer.delete' : 'actions.save')}</Button>}
        </div>
      </DialogContent>
    </Dialog>
  </>;
}

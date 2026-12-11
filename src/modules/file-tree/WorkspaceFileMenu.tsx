import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/utils';
import { Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';
import type { FileTreeNode, Project, WorkspaceFileClipboard, WorkspaceFileMenuTarget } from '@/shared/types';
import { useFileTreeOperations } from '@/modules/file-tree/hooks/useFileTreeOperations';
import { useFileTreeUpload } from '@/modules/file-tree/hooks/useFileTreeUpload';

/** Used by the sidebar's VS Code tree to reuse workspace file operations and their confirmations. */
export function WorkspaceFileMenu({ target, nodeId, uploadRootPath, onClose, onRefresh, onOpenFile, onOpenSessions, onRenameProject, onRemoveProject, onCollapseAll, clipboard, onCopyFile }: {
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
  const entryClass = 'flex h-7 w-full items-center rounded px-3 text-left text-xs hover:bg-accent focus:bg-accent focus:outline-none';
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
    {menuOpen && createPortal(<div ref={menu} role="menu" className="fixed z-[100] max-h-[80vh] w-60 overflow-y-auto rounded border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      style={{ left: Math.max(4, Math.min(target.x, window.innerWidth - 244)), top: Math.max(4, Math.min(target.y, window.innerHeight - 370)) }}>
      {target.item.type === 'file' && <button role="menuitem" className={entryClass} onClick={() => finish(() => onOpenFile?.(target.item.path))}>{t('explorer.open')}</button>}
      {target.isProjectRoot && target.project && onOpenSessions && <button role="menuitem" className={entryClass} onClick={() => finish(() => onOpenSessions(target.project!))}>{t('sessions.title')}</button>}
      {target.project && <>
        <button role="menuitem" className={entryClass} onClick={() => start(() => operations.handleStartCreate(parentPath, 'file'))}>{t('explorer.newFile')}</button>
        <button role="menuitem" className={entryClass} onClick={() => start(() => operations.handleStartCreate(parentPath, 'directory'))}>{t('explorer.newFolder')}</button>
        <button role="menuitem" className={entryClass} onClick={() => start(() => uploadInput.current?.click())}>{t('explorer.upload')}</button>
        <div className="my-1 border-t border-border" />
      </>}
      {target.project && target.item.type === 'file' && <button role="menuitem" className={entryClass} onClick={() => finish(() => onCopyFile({ projectId: target.project!.projectId, path: target.item.path, name: target.item.name }))}>{t('explorer.copyFile')}</button>}
      {target.project && clipboard && <button role="menuitem" className={entryClass} onClick={() => start(() => {
        const dot = clipboard.name.lastIndexOf('.');
        setPasteName(dot > 0 ? `${clipboard.name.slice(0, dot)} copy${clipboard.name.slice(dot)}` : `${clipboard.name} copy`);
      })}>{t('explorer.pasteFile')}</button>}
      <button role="menuitem" className={entryClass} onClick={() => finish(() => { void copyTextToClipboard(target.item.path); })}>{t('actions.copyPath')}</button>
      {target.project && <button role="menuitem" className={entryClass} onClick={() => finish(() => { void copyTextToClipboard(relativePath); })}>{t('explorer.copyRelativePath')}</button>}
      {target.project && <button role="menuitem" className={entryClass} onClick={() => void download()}>{t('explorer.download')}</button>}
      <div className="my-1 border-t border-border" />
      {target.isProjectRoot && target.project ? <>
        {onRenameProject && <button role="menuitem" className={entryClass} onClick={() => finish(() => onRenameProject(target.project!))}>{t('explorer.renameDisplayName')}</button>}
        {onRemoveProject && <button role="menuitem" className={`${entryClass} text-destructive`} onClick={() => finish(() => onRemoveProject(target.project!))}>{t('projects.deleteProject')}</button>}
      </> : target.project && <>
        <button role="menuitem" className={entryClass} onClick={() => start(() => operations.handleStartRename(target.item))}>{t('explorer.rename')}</button>
        <button role="menuitem" className={`${entryClass} text-destructive`} onClick={() => start(() => operations.handleStartDelete(target.item))}>{t('explorer.delete')}</button>
      </>}
      <button role="menuitem" className={entryClass} onClick={() => finish(onRefresh)}>{t('actions.refresh')}</button>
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

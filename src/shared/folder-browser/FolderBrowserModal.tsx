import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Eye, EyeOff, FolderOpen, FolderPlus, Plus } from 'lucide-react';

import { Button, Input, PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';
import { browseFilesystemFolders, createFolderInFilesystem } from '@/shared/folder-browser/workspaceApi';
import { getParentPath, joinFolderPath } from '@/shared/folder-browser/pathUtils';
import type { FolderSuggestion } from '@/shared/types';

export type FolderBrowserModalProps = {
  isOpen: boolean;
  autoAdvanceOnSelect?: boolean;
  nodeId?: string;
  initialPath?: string;
  title?: string;
  onClose: () => void;
  onFolderSelected: (folderPath: string, advanceToConfirm: boolean) => void;
};

/** Filesystem folder picker modal supporting local and Hub-proxied remote nodes. */
export default function FolderBrowserModal({
  isOpen,
  autoAdvanceOnSelect = false,
  nodeId,
  initialPath,
  title,
  onClose,
  onFolderSelected,
}: FolderBrowserModalProps) {
  const { t } = useTranslation();
  const resolvedInitialPath = initialPath?.trim() || '~';
  const modalTitle = title?.trim() || t('folderBrowser.title');
  const [currentPath, setCurrentPath] = useState(resolvedInitialPath);
  const [folders, setFolders] = useState<FolderSuggestion[]>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [showHiddenFolders, setShowHiddenFolders] = useState(false);
  const [showNewFolderInput, setShowNewFolderInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keep the loader stable across locale changes: t lands in a ref so an
  // open browser does not reload and snap back to the initial folder when the
  // user switches language.
  const loadFoldersRef = useRef<(pathToLoad: string) => Promise<void>>();

  const loadFolders = useCallback(async (pathToLoad: string) => {
    setLoadingFolders(true);
    setError(null);

    try {
      const result = await browseFilesystemFolders(pathToLoad, nodeId);
      setCurrentPath(result.path);
      setFolders(result.suggestions);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : t('folderBrowser.loadFailed'));
    } finally {
      setLoadingFolders(false);
    }
  }, [nodeId, t]);

  useEffect(() => {
    loadFoldersRef.current = loadFolders;
  }, [loadFolders]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    void loadFoldersRef.current?.(resolvedInitialPath);
  }, [isOpen, nodeId, resolvedInitialPath]);

  const visibleFolders = useMemo(
    () =>
      folders
        .filter((folder) => showHiddenFolders || !folder.name.startsWith('.'))
        .sort((firstFolder, secondFolder) =>
          firstFolder.name.toLowerCase().localeCompare(secondFolder.name.toLowerCase()),
        ),
    [folders, showHiddenFolders],
  );

  const resetNewFolderState = useCallback(() => {
    setShowNewFolderInput(false);
    setNewFolderName('');
  }, []);

  const handleClose = useCallback(() => {
    setError(null);
    resetNewFolderState();
    onClose();
  }, [onClose, resetNewFolderState]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !showNewFolderInput) {
        event.preventDefault();
        handleClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleClose, isOpen, showNewFolderInput]);

  const handleCreateFolder = useCallback(async () => {
    if (!newFolderName.trim()) {
      return;
    }

    setCreatingFolder(true);
    setError(null);

    try {
      const folderPath = joinFolderPath(currentPath, newFolderName);
      const createdPath = await createFolderInFilesystem(folderPath, nodeId);
      resetNewFolderState();
      await loadFolders(createdPath);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : t('folderBrowser.createFailed'));
    } finally {
      setCreatingFolder(false);
    }
  }, [currentPath, loadFolders, newFolderName, nodeId, resetNewFolderState, t]);

  const parentPath = getParentPath(currentPath);

  if (!isOpen) {
    return null;
  }

  const modalContent = (
    <div
      data-testid="folder-browser-modal"
      role="dialog"
      aria-modal="true"
      aria-label={modalTitle}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          handleClose();
        }
      }}
      data-friday-scrim="true"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-[var(--surface-scrim)] p-4 backdrop-blur-[2px]"
    >
      <div className="friday-gba-modal friday-gba-step-enter flex h-[min(560px,80vh)] w-full max-w-2xl flex-col overflow-hidden border border-[var(--surface-hairline)] border-t-[3px] border-t-primary bg-[var(--surface-card)] dark:bg-[var(--surface-sidebar)] dark:shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--surface-hairline)] bg-[#F6F9FC] px-4 py-3 dark:bg-[var(--surface-sidebar)]">
          <h3 className="text-sm font-semibold text-foreground">{modalTitle}</h3>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setShowHiddenFolders((previous) => !previous)}
              className={`p-1.5 transition-colors ${
                showHiddenFolders
                  ? 'bg-primary/15 text-primary'
                  : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
              title={showHiddenFolders ? t('folderBrowser.hideHidden') : t('folderBrowser.showHidden')}
            >
              {showHiddenFolders ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={() => setShowNewFolderInput((previous) => !previous)}
              className={`p-1.5 transition-colors ${
                showNewFolderInput
                  ? 'bg-primary/15 text-primary'
                  : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
              title={t('folderBrowser.createNew')}
            >
              <Plus className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label="关闭"
              onClick={handleClose}
              className="p-1.5 text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <PixelCloseIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {showNewFolderInput && (
          <div className="border-b border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-4 py-3">
            <div className="flex items-center gap-2">
              <Input
                type="text"
                value={newFolderName}
                onChange={(event) => setNewFolderName(event.target.value)}
                placeholder="新文件夹名…"
                className="friday-gba-input flex-1 border-[var(--surface-hairline)] dark:bg-[var(--surface-chat)]"
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    void handleCreateFolder();
                  }
                  if (event.key === 'Escape') {
                    resetNewFolderState();
                  }
                }}
                autoFocus
              />
              <Button
                size="sm"
                onClick={() => void handleCreateFolder()}
                disabled={!newFolderName.trim() || creatingFolder}
                className="friday-gba-btn-primary"
              >
                {creatingFolder ? <PixelBusyMatrix className="h-3.5 w-3.5" /> : t('folderBrowser.create')}
              </Button>
              <Button size="sm" variant="ghost" onClick={resetNewFolderState}>
                {t('common:cancel')}
              </Button>
            </div>
          </div>
        )}

        {error && (
          <div className="px-4 pt-3">
            <p className="text-xs text-destructive">{error}</p>
          </div>
        )}

        <div className="flex-1 overflow-y-auto bg-[var(--surface-chat)] p-4">
          {loadingFolders ? (
            <div className="flex items-center justify-center py-8">
              <PixelBusyMatrix className="h-4 w-4 text-emerald-500" />
            </div>
          ) : (
            <div className="space-y-1">
              {parentPath && (
                <button
                  type="button"
                  onClick={() => void loadFolders(parentPath)}
                  className="friday-gba-card flex w-full items-center gap-3 px-3 py-2.5 text-left text-xs hover:bg-[var(--surface-hover)]"
                >
                  <FolderOpen className="h-4 w-4 text-muted-foreground" />
                  <span className="font-medium text-foreground">..</span>
                </button>
              )}

              {visibleFolders.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  {t('folderBrowser.noSubfolders')}
                </div>
              ) : (
                visibleFolders.map((folder) => (
                  <div key={folder.path} className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void loadFolders(folder.path)}
                      className="friday-gba-card flex flex-1 items-center gap-3 px-3 py-2.5 text-left text-xs hover:bg-[var(--surface-hover)]"
                    >
                      <FolderPlus className="h-4 w-4 text-primary" />
                      <span className="font-medium text-foreground">
                        {folder.name}
                      </span>
                    </button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onFolderSelected(folder.path, autoAdvanceOnSelect)}
                      className="friday-gba-btn-secondary px-3 text-xs"
                    >
                      {t('folderBrowser.select')}
                    </Button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>

        <div className="border-t border-[var(--surface-hairline)] bg-[var(--surface-sidebar)]">
          <div className="flex items-center gap-2 bg-[var(--surface-bubble)] px-4 py-2.5">
            <span className="text-xs text-muted-foreground">{t('folderBrowser.pathLabel')}</span>
            <code className="flex-1 truncate font-mono text-xs text-foreground">
              {currentPath}
            </code>
          </div>
          <div className="flex items-center justify-end gap-2 px-4 py-3">
            <Button variant="ghost" size="sm" onClick={handleClose}>
              {t('common:cancel')}
            </Button>
            <Button
              size="sm"
              className="friday-gba-btn-primary bg-primary text-primary-foreground hover:bg-primary/90"
              onClick={() => onFolderSelected(currentPath, autoAdvanceOnSelect)}
            >
              {t('folderBrowser.useThisFolder')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}

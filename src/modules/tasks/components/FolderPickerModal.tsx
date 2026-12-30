import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUp,
  ChevronRight,
  Folder,
  FolderGit2,
  FolderOpen,
  Loader2,
} from 'lucide-react';

import { api, readApiErrorMessage } from '@/shared/api';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import {
  ImeInput,
  isImeComposingEvent,
  PixelCloseIcon,
  restoreFocusSafely,
  useOverlayLayer,
} from '@/shared/ui';

type BrowseSuggestion = {
  path: string;
  name: string;
  type: 'directory' | 'file';
  isGitRepository?: boolean;
};

type BreadcrumbSegment = {
  label: string;
  path: string;
};

export type FolderPickerModalProps = {
  mode: 'open-project' | 'attach';
  nodeId?: string;
  nodeLabel?: string;
  selfPeerId?: string;
  initialPath?: string | null;
  existingPaths?: readonly string[];
  onClose: () => void;
  onConfirm: (selection: { folderPath: string; title?: string }) => Promise<void> | void;
};

function normalizeComparePath(raw: string): string {
  const clean = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!clean) return '';
  return /^[a-z]:|^\/\//i.test(clean) ? clean.toLowerCase() : clean;
}

function deriveFolderBasename(rawPath: string): string {
  const clean = rawPath.trim().replace(/[\\/]+$/, '');
  if (!clean) return '';
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? clean;
}

function buildBreadcrumbs(rawPath: string): BreadcrumbSegment[] {
  const trimmed = rawPath.trim();
  if (!trimmed) return [];

  // Windows drive path (e.g. D:\workbench\repo or D:/workbench/repo)
  const winDriveMatch = trimmed.match(/^([A-Za-z]:)[\\/]?/);
  if (winDriveMatch) {
    const driveRoot = `${winDriveMatch[1]}\\`;
    const rest = trimmed.slice(winDriveMatch[0].length);
    const parts = rest.split(/[\\/]/).filter(Boolean);
    const segments: BreadcrumbSegment[] = [{ label: driveRoot, path: driveRoot }];
    let acc = driveRoot;
    for (const part of parts) {
      acc = acc.endsWith('\\') ? `${acc}${part}` : `${acc}\\${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }

  // POSIX absolute path (e.g. /Users/dev/code)
  if (trimmed.startsWith('/')) {
    const parts = trimmed.split('/').filter(Boolean);
    const segments: BreadcrumbSegment[] = [{ label: '/', path: '/' }];
    let acc = '';
    for (const part of parts) {
      acc = `${acc}/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }

  return [{ label: trimmed, path: trimmed }];
}

function resolveParentPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === '/') return null;

  // Windows drive root (e.g. C:\ or C:)
  if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) return null;
  const winDriveMatch = trimmed.match(/^([A-Za-z]:)[\\/]/);
  if (winDriveMatch) {
    const withoutTrailing = trimmed.replace(/[\\/]+$/, '');
    const lastSep = Math.max(withoutTrailing.lastIndexOf('\\'), withoutTrailing.lastIndexOf('/'));
    if (lastSep <= 2) return `${winDriveMatch[1]}\\`;
    return withoutTrailing.slice(0, lastSep);
  }

  // POSIX path
  const withoutTrailing = trimmed.replace(/\/+$/, '');
  const lastSlash = withoutTrailing.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return withoutTrailing.slice(0, lastSlash);
}

/**
 * Interactive local/remote directory browser modal for `v3.5.21`:
 * - `mode="open-project"`: select any existing folder to open/create a project via `POST /api/tasks/open-folder`.
 * - `mode="attach"`: select an additional folder to mount onto an existing project via `PATCH /api/tasks/:id`.
 */
export function FolderPickerModal({
  mode,
  nodeId,
  nodeLabel,
  selfPeerId,
  initialPath = null,
  existingPaths = [],
  onClose,
  onConfirm,
}: FolderPickerModalProps) {
  const targetNodeId = useMemo(() => {
    const normalized = normalizePeerId(nodeId, selfPeerId);
    return normalized && !isLocalNode(normalized, selfPeerId) ? normalized : undefined;
  }, [nodeId, selfPeerId]);

  const [currentPath, setCurrentPath] = useState(initialPath?.trim() ?? '');
  const [pathInput, setPathInput] = useState(initialPath?.trim() ?? '');
  const [entries, setEntries] = useState<BrowseSuggestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [customTitle, setCustomTitle] = useState('');

  const browseSeqRef = useRef(0);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, []);

  const closeWithFocusReturn = useCallback(() => {
    const previousFocus = previousFocusRef.current;
    previousFocusRef.current = null;
    onClose();
    restoreFocusSafely(previousFocus);
  }, [onClose]);

  const existingNormalizedSet = useMemo(
    () => new Set(existingPaths.map((p) => normalizeComparePath(p)).filter(Boolean)),
    [existingPaths],
  );

  const browseDirectory = useCallback(
    async (targetPath: string | null) => {
      const seq = ++browseSeqRef.current;
      setLoading(true);
      setError('');
      try {
        const response = await api.browseFilesystem(targetPath, false, targetNodeId);
        const body = await response.json().catch(() => null);
        if (browseSeqRef.current !== seq) return;
        if (!response.ok) {
          setError(readApiErrorMessage(body) || `无法浏览该目录（HTTP ${response.status}）`);
          setEntries([]);
          return;
        }
        const record = (body && typeof body === 'object' ? body : {}) as {
          path?: string;
          suggestions?: unknown[];
          entries?: unknown[];
        };
        const resolved = typeof record.path === 'string' && record.path.trim()
          ? record.path.trim()
          : (targetPath?.trim() ?? '');
        const rawList = Array.isArray(record.suggestions)
          ? record.suggestions
          : Array.isArray(record.entries)
            ? record.entries
            : [];
        const dirs: BrowseSuggestion[] = rawList
          .filter((item): item is BrowseSuggestion => {
            if (!item || typeof item !== 'object') return false;
            const entry = item as Partial<BrowseSuggestion>;
            return (
              typeof entry.path === 'string'
              && typeof entry.name === 'string'
              && (!entry.type || entry.type === 'directory')
            );
          })
          .map((item) => ({
            path: item.path,
            name: item.name,
            type: 'directory',
            ...(item.isGitRepository ? { isGitRepository: true } : {}),
          }));
        setCurrentPath(resolved);
        setPathInput(resolved);
        setEntries(dirs);
      } catch (err) {
        if (browseSeqRef.current !== seq) return;
        setError(err instanceof Error ? err.message : '读取目录失败，请检查路径后重试');
        setEntries([]);
      } finally {
        if (browseSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [targetNodeId],
  );

  useEffect(() => {
    void browseDirectory(initialPath?.trim() || null);
  }, [browseDirectory, initialPath]);

  useOverlayLayer({
    open: true,
    kind: 'dialog',
    closeOnEscape: true,
    lockBodyScroll: true,
    canClose: () => !submitting,
    onClose: closeWithFocusReturn,
  });

  const effectiveTargetPath = pathInput.trim() || currentPath.trim();
  const breadcrumbs = useMemo(() => buildBreadcrumbs(currentPath), [currentPath]);
  const parentPath = useMemo(() => resolveParentPath(currentPath), [currentPath]);
  const suggestedName = useMemo(
    () => deriveFolderBasename(effectiveTargetPath),
    [effectiveTargetPath],
  );
  const alreadyAttached = useMemo(() => {
    if (mode !== 'attach' || !effectiveTargetPath) return false;
    return existingNormalizedSet.has(normalizeComparePath(effectiveTargetPath));
  }, [effectiveTargetPath, existingNormalizedSet, mode]);

  const handleGoPath = (event: React.FormEvent) => {
    event.preventDefault();
    const target = pathInput.trim();
    if (!target) {
      void browseDirectory(null);
      return;
    }
    void browseDirectory(target);
  };

  const handleConfirm = async () => {
    const target = effectiveTargetPath;
    if (!target) {
      setError('请先选择或输入一个有效目录路径');
      return;
    }
    if (mode === 'attach' && alreadyAttached) {
      setError('该文件夹已关联至当前项目');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await onConfirm({
        folderPath: target,
        ...(mode === 'open-project' && customTitle.trim() ? { title: customTitle.trim() } : {}),
      });
      closeWithFocusReturn();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请检查所选目录是否可访问');
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = mode === 'open-project' ? '打开文件夹' : '添加关联文件夹';
  const confirmLabel =
    submitting
      ? (mode === 'open-project' ? '正在打开…' : '正在添加…')
      : (mode === 'open-project' ? '打开此文件夹' : '添加此文件夹');

  const modalNode = (
    <div
      data-escape-layer
      data-overlay-managed="true"
      data-overlay-kind="dialog"
      data-friday-scrim="true"
      data-testid="folder-picker-backdrop"
      className="fixed inset-0 z-[9920] flex items-center justify-center bg-[var(--surface-scrim)] p-4 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) closeWithFocusReturn();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        data-testid="folder-picker-modal"
        className="friday-gba-modal friday-gba-step-enter flex max-h-[86vh] w-full max-w-xl flex-col gap-3.5 p-5 text-foreground"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--surface-hairline)] pb-3">
          <div className="flex min-w-0 items-center gap-2">
            <FolderOpen className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <h3 className="text-sm font-semibold">{modalTitle}</h3>
            {nodeLabel && (
              <span
                data-testid="folder-picker-node-badge"
                className="truncate rounded-sm bg-[var(--surface-active)] px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground"
              >
                {nodeLabel}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={closeWithFocusReturn}
            aria-label="关闭"
            className="rounded-sm p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-45"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Path Input Bar + Up Button */}
        <form onSubmit={handleGoPath} className="flex items-center gap-2">
          <button
            type="button"
            data-testid="folder-picker-up-btn"
            disabled={!parentPath || loading || submitting}
            title={parentPath ? `返回上级：${parentPath}` : '已是根目录'}
            onClick={() => {
              if (parentPath) void browseDirectory(parentPath);
            }}
            className="friday-gba-btn-secondary inline-flex h-9 shrink-0 items-center gap-1 px-2.5 text-xs disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
            <span>上级</span>
          </button>
          <ImeInput
            type="text"
            aria-label="目录路径"
            data-testid="folder-picker-path-input"
            value={pathInput}
            onValueChange={setPathInput}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isImeComposingEvent(event)) {
                event.preventDefault();
              }
            }}
            placeholder="输入或粘贴绝对路径（支持 ~ 展开）"
            className="friday-gba-input h-9 min-w-0 flex-1 px-3 font-mono text-xs"
          />
          <button
            type="submit"
            data-testid="folder-picker-go-btn"
            disabled={loading || submitting}
            className="friday-gba-btn-secondary h-9 shrink-0 px-3 text-xs font-medium disabled:opacity-45"
          >
            前往
          </button>
        </form>

        {/* Breadcrumbs */}
        {breadcrumbs.length > 0 && (
          <nav
            aria-label="目录路径导航"
            data-testid="folder-picker-breadcrumbs"
            className="flex flex-wrap items-center gap-1 rounded-sm bg-[var(--surface-bubble)] px-2.5 py-1.5 text-[11.5px]"
          >
            {breadcrumbs.map((segment, index) => {
              const isLast = index === breadcrumbs.length - 1;
              return (
                <span key={segment.path} className="inline-flex items-center gap-1">
                  {index > 0 && (
                    <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/55" aria-hidden="true" />
                  )}
                  <button
                    type="button"
                    disabled={loading || submitting}
                    data-testid={`folder-picker-crumb-${index}`}
                    onClick={() => void browseDirectory(segment.path)}
                    className={`max-w-[180px] truncate rounded px-1 py-0.5 font-mono transition-colors ${
                      isLast
                        ? 'font-semibold text-foreground'
                        : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                    }`}
                    title={segment.path}
                  >
                    {segment.label}
                  </button>
                </span>
              );
            })}
          </nav>
        )}

        {/* Error Alert */}
        {error && (
          <p
            role="alert"
            data-testid="folder-picker-error"
            className="rounded-sm bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </p>
        )}

        {/* Subdirectory List */}
        <div
          data-testid="folder-picker-list"
          className="min-h-[200px] max-h-[280px] flex-1 overflow-y-auto rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] p-1.5"
        >
          {loading ? (
            <div
              data-testid="folder-picker-loading"
              className="flex h-full min-h-[180px] items-center justify-center gap-2 text-xs text-muted-foreground"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>正在读取目录…</span>
            </div>
          ) : entries.length === 0 ? (
            <div className="flex h-full min-h-[180px] flex-col items-center justify-center gap-1 px-4 text-center text-xs text-muted-foreground">
              <span>此目录下没有可展开的子文件夹</span>
              <span className="text-[11px] opacity-80">可直接点击右下角按钮选择当前目录</span>
            </div>
          ) : (
            <ul className="space-y-0.5">
              {entries.map((entry) => {
                const isAttachedEntry =
                  mode === 'attach' && existingNormalizedSet.has(normalizeComparePath(entry.path));
                return (
                  <li key={entry.path}>
                    <button
                      type="button"
                      data-testid={`folder-picker-entry-${entry.name}`}
                      onClick={() => void browseDirectory(entry.path)}
                      title={entry.path}
                      className="flex w-full items-center justify-between gap-2 rounded-sm px-2.5 py-2 text-left text-xs text-foreground transition-colors hover:bg-[var(--surface-hover)]"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {entry.isGitRepository ? (
                          <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                        ) : (
                          <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        )}
                        <span className="truncate font-mono">{entry.name}</span>
                        {entry.isGitRepository && (
                          <span className="shrink-0 rounded-sm bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-primary dark:text-[var(--gba-blue)]">
                            Git
                          </span>
                        )}
                        {isAttachedEntry && (
                          <span className="shrink-0 rounded-sm bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            已关联
                          </span>
                        )}
                      </span>
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Optional Custom Project Title in `open-project` Mode */}
        {mode === 'open-project' && (
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-muted-foreground">项目名称（可选）</span>
            <ImeInput
              type="text"
              data-testid="folder-picker-title-input"
              value={customTitle}
              onValueChange={setCustomTitle}
              placeholder={suggestedName ? `留空默认使用「${suggestedName}」` : '留空自动取文件夹名'}
              className="friday-gba-input h-8 w-full px-3 text-xs"
            />
          </label>
        )}

        {/* Reassurance Note */}
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {mode === 'open-project'
            ? '不会向所选文件夹写入任何模板文件；重复打开同一目录会自动定位到已有项目。'
            : '仅将此文件夹关联至当前项目，后续移除关联绝不会删除磁盘上的任何原文件。'}
        </p>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--surface-hairline)] pt-3">
          <div className="min-w-0 flex-1">
            <span className="block text-[10.5px] text-muted-foreground">当前选择</span>
            <span
              data-testid="folder-picker-selected-path"
              title={effectiveTargetPath}
              className="block truncate font-mono text-xs text-foreground"
            >
              {effectiveTargetPath || '—'}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={closeWithFocusReturn}
              className="friday-gba-btn-secondary h-9 px-3.5 text-xs"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="folder-picker-confirm-btn"
              disabled={!effectiveTargetPath || submitting || (mode === 'attach' && alreadyAttached)}
              onClick={() => void handleConfirm()}
              className="friday-gba-btn-primary h-9 px-4 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-45"
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}

export default FolderPickerModal;

import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ArrowLeft,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  Download,
  Ellipsis,
  ExternalLink,
  Eye,
  FileText,
  GitCompare,
  ListTree,
  LocateFixed,
  Pencil,
  RefreshCw,
  Rows2,
  Search,
  Table2,
  Terminal,
} from 'lucide-react';

import { useEditorTerminalSync } from '@/modules/code-editor/hooks/useEditorTerminalSync';
import {
  CodeReadOnlyBody,
  type CodeLineSelectionQuote,
} from '@/modules/code-editor/components/CodeReadOnlyBody';
import { CsvReadOnlyBody } from '@/modules/code-editor/components/CsvReadOnlyBody';
import { DiffReadOnlyBody } from '@/modules/code-editor/components/DiffReadOnlyBody';
import { ImagePanZoomBody } from '@/modules/code-editor/components/ImagePanZoomBody';
import { InlineCodeEditorBody } from '@/modules/code-editor/components/InlineCodeEditorBody';
import { MarkdownSplitDivider } from '@/modules/code-editor/components/MarkdownSplitDivider';
import { MarkdownReadOnlyBody } from '@/modules/code-editor/components/MarkdownReadOnlyBody';
import { QuoteSelectionFloatingBar } from '@/modules/code-editor/components/QuoteSelectionFloatingBar';
import { StagedQuotesTray } from '@/modules/code-editor/components/StagedQuotesTray';
import { ViewerFindBar } from '@/modules/code-editor/components/ViewerFindBar';
import {
  addStagedQuote,
  dispatchQuoteToChat,
  extractSelectionQuoteFromContainer,
  QUOTE_DBLCLICK_SUPPRESS_MS,
  QUOTE_FLOAT_SHOW_DELAY_MS,
  type QuoteToChatDetail,
} from '@/modules/code-editor/utils/quoteToChat';
import type {
  FileReadOnlyViewerProps,
  FileViewerMode,
  GitFileGutterData,
  ReadOnlyFileKind,
} from '@/modules/code-editor/types';
import {
  areFileSnapshotsConsistent,
  buildBreadcrumbSegments,
  classifyFileReadError,
  CORRUPTED_IMAGE_PREVIEW_MESSAGE,
  countTextLines,
  createBoundedImagePreviewBlob,
  detectReadOnlyFileKind,
  extractFileSnapshotMeta,
  extractMarkdownOutline,
  FILE_CHANGED_DURING_READ_CODE,
  FILE_CHANGED_DURING_READ_MESSAGE,
  isCsvFileName,
  isEditableInTerminalKind,
  isHtmlFileName,
  pathsMatch,
  readChunkedResponseBytesWithGuard,
  resolveProjectIdForNodeFile,
  validateImagePreviewLimits,
  type FileReadErrorKind,
} from '@/modules/code-editor/utils/fileReader';
import '@/modules/code-editor/viewer.css';
import { requestRevealFileInTree } from '@/modules/file-tree';
import { api, readApiErrorMessage, readApiJson } from '@/shared/api';
import { getCurrentSelfPeerId, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import {
  applyTextSearchHighlights,
  clearTextSearchHighlights,
  collectTextSearchMatches,
  getOverlayStackSnapshot,
  ImageLightboxModal,
  isImeComposingEvent,
  PixelBusyMatrix,
  restoreFocusSafely,
  scrollSearchRangeIntoView,
} from '@/shared/ui';

// Mobile and media-only views must not download xterm or start a shell.
const EditorShell = lazy(() => import('@/modules/standalone-shell').then(({ StandaloneShell }) => ({
  default: StandaloneShell,
})));

type ReadOnlyLoadState = {
  kind: ReadOnlyFileKind;
  loadedPath: string;
  loadedNodeId: string;
  content: string;
  mediaUrl: string;
  fileRev: string | null;
  projectId: string | null;
  loading: boolean;
  error: string;
  errorKind: FileReadErrorKind | null;
  errorCode: string | null;
  errorDetail: string | null;
  notFound: boolean;
};

type GitGutterSnapshot = {
  path: string;
  nodeId: string;
  data: GitFileGutterData | null;
};

function normalizeGitGutterResponse(raw: unknown): GitFileGutterData | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (rec.isGitRepo !== true) {
    return {
      isGitRepo: false,
      addedLines: [],
      modifiedLines: [],
      deletedAfterLines: [],
      additions: 0,
      deletions: 0,
    };
  }
  const toLineList = (val: unknown): number[] =>
    Array.isArray(val)
      ? val.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0)
      : [];
  const statusRaw = typeof rec.status === 'string' ? rec.status : 'clean';
  const status = (
    statusRaw === 'clean'
    || statusRaw === 'modified'
    || statusRaw === 'added'
    || statusRaw === 'untracked'
    || statusRaw === 'deleted'
    || statusRaw === 'renamed'
  )
    ? statusRaw
    : 'clean';

  return {
    isGitRepo: true,
    ...(typeof rec.repoRoot === 'string' ? { repoRoot: rec.repoRoot } : {}),
    ...(typeof rec.relativePath === 'string' ? { relativePath: rec.relativePath } : {}),
    status,
    addedLines: toLineList(rec.addedLines),
    modifiedLines: toLineList(rec.modifiedLines),
    deletedAfterLines: toLineList(rec.deletedAfterLines),
    additions: typeof rec.additions === 'number' && Number.isFinite(rec.additions) ? Math.max(0, Math.trunc(rec.additions)) : 0,
    deletions: typeof rec.deletions === 'number' && Number.isFinite(rec.deletions) ? Math.max(0, Math.trunc(rec.deletions)) : 0,
    ...(typeof rec.headContent === 'string' ? { headContent: rec.headContent } : {}),
  };
}

function shouldSkipViewerSearchElement(element: Element): boolean {
  if (element.getAttribute('data-quote-ignore') === 'true') return true;
  if (element.getAttribute('data-testid') === 'file-viewer-outline') return true;
  if (element.getAttribute('role') === 'status') return true;
  if (element.tagName.toUpperCase() === 'TD' && element.classList.contains('select-none')) {
    return true;
  }
  return false;
}

function isViewerFindShortcutBlockedElement(element: HTMLElement | null): boolean {
  if (!element) return false;
  if (
    element.closest('.xterm')
    || element.closest('[role="dialog"]')
    || element.closest('[role="alertdialog"]')
    || element.closest('[data-testid="group-chat-panel"]')
  ) {
    return true;
  }
  const tag = element.tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable;
}

/**
 * Used by Files and standalone routes for the primary editor, and by mobile chat for read-only previews.
 * Supports Markdown (GFM + KaTeX + highlight.js + lazy Mermaid + outline), highlighted code,
 * read-only unified diff, image lightbox, PDF, video/audio, and Neovim/Vim terminal sync state.
 */
export const FileReadOnlyViewer = memo(function FileReadOnlyViewer({
  file,
  nodeId,
  nodeName,
  remoteNode,
  backLabel,
  onBack,
  reloadToken = 0,
  onLoaded,
  syncState,
  primaryEditor = false,
  initialViewMode,
  onViewModeChange,
  draftContent,
  onDraftChange,
  onSaved,
  isActive = true,
  targetLine,
  requestId,
  onEditorFileChanged,
  onOpenInTerminal: openFromPreview,
  isStandalone = false,
  hideHeader = false,
  wrapCodeLines = false,
}: FileReadOnlyViewerProps) {
  const selfPeerId = getCurrentSelfPeerId();
  const effectiveNodeId = normalizePeerId(
    remoteNode?.id ?? nodeId ?? file.nodeId,
    selfPeerId,
  );
  const isRemote = isRemoteNode(effectiveNodeId, selfPeerId);
  const remoteNodeLabel = remoteNode?.name || nodeName || file.nodeName || effectiveNodeId;
  const activePath = file.path;
  const activeName = file.name || activePath.replace(/\\/g, '/').split('/').pop() || activePath;

  const initialKind = useMemo(
    () => detectReadOnlyFileKind(activeName, activePath, file.diffInfo),
    [activeName, activePath, file.diffInfo],
  );

  const [state, setState] = useState<ReadOnlyLoadState>({
    kind: initialKind,
    loadedPath: initialKind === 'diff' ? activePath : '',
    loadedNodeId: initialKind === 'diff' ? effectiveNodeId : '',
    content: '',
    mediaUrl: '',
    fileRev: null,
    projectId: file.projectName?.trim() || null,
    loading: initialKind !== 'diff',
    error: '',
    errorKind: null,
    errorCode: null,
    errorDetail: null,
    notFound: false,
  });

  const [showOutline, setShowOutline] = useState(true);
  const [markdownSourceView, setMarkdownSourceView] = useState(false);
  // Toggles CSV/TSV preview between structured table mode and raw source code view; resets on file switch.
  const [csvRawView, setCsvRawView] = useState(false);
  const htmlViewKey = `${effectiveNodeId}::${activePath}::${requestId ?? ''}::${targetLine ?? ''}`;
  const defaultHtmlViewMode: 'source' | 'preview' = targetLine && targetLine > 0 ? 'source' : 'preview';
  const [htmlViewOverride, setHtmlViewOverride] = useState<{ key: string; mode: 'source' | 'preview' } | null>(null);
  const htmlViewMode: 'source' | 'preview' =
    htmlViewOverride && htmlViewOverride.key === htmlViewKey ? htmlViewOverride.mode : defaultHtmlViewMode;
  const setHtmlViewMode = (mode: 'source' | 'preview') => setHtmlViewOverride({ key: htmlViewKey, mode });
  // Active viewer mode: defaults to preview-first so opening files never spawns Neovim PTYs unexpectedly.
  const [viewMode, setViewMode] = useState<FileViewerMode>(() => initialViewMode ?? 'preview');
  // Neovim-only sub-layout (edit / fullscreen preview / columns / rows) preserved when viewMode === 'neovim'.
  const [layout, setLayout] = useState<'edit' | 'preview' | 'columns' | 'rows'>('edit');
  const formatted = layout === 'preview';
  // Unsaved inline editor buffer for the active file (null means clean / matching disk content).
  const [localDraft, setLocalDraft] = useState<string | null>(() => draftContent ?? null);
  // True while api.saveFile is persisting the active inline draft.
  const [inlineSaving, setInlineSaving] = useState(false);
  // Brief confirmation flag set after an inline save succeeds cleanly.
  const [inlineJustSaved, setInlineJustSaved] = useState(false);
  // Error string surfaced in the inline editor toolbar when api.saveFile fails.
  const [inlineSaveError, setInlineSaveError] = useState('');
  // Set when an external disk reloadToken arrives while the inline buffer is dirty, pausing auto-reload.
  const [externalDiskChanged, setExternalDiskChanged] = useState(false);
  const [showGitDiff, setShowGitDiff] = useState(false);
  const [gitGutter, setGitGutter] = useState<GitGutterSnapshot>({
    path: '',
    nodeId: '',
    data: null,
  });
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [imageLightboxOpen, setImageLightboxOpen] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [manualReloadNonce, setManualReloadNonce] = useState(0);
  const [activeQuoteBar, setActiveQuoteBar] = useState<{
    viewKey: string;
    quote: QuoteToChatDetail;
    position: { top: number; left: number };
    mode: 'selection' | 'lines';
  } | null>(null);
  const [clearLineSelectionNonce, setClearLineSelectionNonce] = useState(0);
  // Scopes the in-page find bar to the active file so file switches or background tabs never resurrect a stale bar.
  const [findOpenFileKey, setFindOpenFileKey] = useState<string | null>(null);
  // Current in-page find query text entered in ViewerFindBar.
  const [findQuery, setFindQuery] = useState('');
  // Case-sensitivity toggle for in-page viewer search highlights.
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  // 0-based active match cursor cycled by Enter / Shift+Enter and prev/next buttons.
  const [findActiveIndex, setFindActiveIndex] = useState(0);
  // Monotonic counter incremented on Cmd/Ctrl+F to re-focus and select ViewerFindBar's input.
  const [findFocusToken, setFindFocusToken] = useState(0);

  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const readerContainerRef = useRef<HTMLDivElement | null>(null);
  const findTriggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const findPreviousFocusRef = useRef<HTMLElement | null>(null);
  const findRangesRef = useRef<Range[]>([]);
  const findMatchCountRef = useRef(0);
  const findMatchListenersRef = useRef(new Set<() => void>());
  const viewerHighlightOwnerId = `file-viewer-find:${useId()}`;
  const quoteShowTimerRef = useRef<number | null>(null);
  const suppressQuoteUntilRef = useRef<number>(0);
  const generationRef = useRef(0);
  const gutterGenerationRef = useRef(0);
  const prevTargetKeyRef = useRef<string>('');
  const localDraftRef = useRef<string | null>(localDraft);
  const activeTargetRef = useRef<{ path: string; nodeId: string }>({
    path: activePath,
    nodeId: effectiveNodeId,
  });
  const onLoadedRef = useRef(onLoaded);
  useEffect(() => {
    onLoadedRef.current = onLoaded;
  }, [onLoaded]);
  useEffect(() => {
    localDraftRef.current = localDraft;
  }, [localDraft]);
  useEffect(() => {
    activeTargetRef.current = { path: activePath, nodeId: effectiveNodeId };
  }, [activePath, effectiveNodeId]);

  const fileSwitchKey = `${effectiveNodeId}::${activePath}::${requestId ?? ''}::${primaryEditor ? 1 : 0}`;
  // Resets transient viewer mode and overlay states synchronously during render when switching files.
  const [trackedFileSwitchKey, setTrackedFileSwitchKey] = useState(fileSwitchKey);
  if (trackedFileSwitchKey !== fileSwitchKey) {
    setTrackedFileSwitchKey(fileSwitchKey);
    setViewMode(initialViewMode ?? 'preview');
    setLayout('edit');
    setMarkdownSourceView(false);
    setCsvRawView(false);
    setShowGitDiff(false);
    setImageLightboxOpen(false);
    setMoreMenuOpen(false);
    setActiveQuoteBar(null);
    setClearLineSelectionNonce((prev) => prev + 1);
  }

  const draftScopeKey = `${effectiveNodeId}::${activePath}`;
  // Reseeds inline draft state from parent tab storage only when the active file path/node changes.
  const [trackedDraftScopeKey, setTrackedDraftScopeKey] = useState(draftScopeKey);
  if (trackedDraftScopeKey !== draftScopeKey) {
    setTrackedDraftScopeKey(draftScopeKey);
    setLocalDraft(draftContent ?? null);
    setInlineSaving(false);
    setInlineJustSaved(false);
    setInlineSaveError('');
    setExternalDiskChanged(false);
  }

  useEffect(() => () => {
    if (quoteShowTimerRef.current !== null) {
      window.clearTimeout(quoteShowTimerRef.current);
      quoteShowTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!moreMenuOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [moreMenuOpen]);

  const loadDocument = useCallback(
    async (background: boolean) => {
      const requestId = ++generationRef.current;
      const targetKind = detectReadOnlyFileKind(activeName, activePath, file.diffInfo);

      if (targetKind === 'diff') {
        const diffSample =
          file.diffInfo?.newContent ?? file.diffInfo?.new_string ?? file.diffInfo?.oldContent ?? '';
        setState((prev) => ({
          ...prev,
          kind: 'diff',
          loadedPath: activePath,
          loadedNodeId: effectiveNodeId,
          content: diffSample,
          fileRev: null,
          loading: false,
          error: '',
          errorKind: null,
          errorCode: null,
          errorDetail: null,
          notFound: false,
        }));
        onLoadedRef.current?.({
          filePath: activePath,
          fileRev: null,
          lineCount: countTextLines(diffSample),
        });
        return;
      }

      if (!background) {
        setState((prev) => {
          if (prev.mediaUrl) URL.revokeObjectURL(prev.mediaUrl);
          return {
            ...prev,
            kind: targetKind,
            loadedPath: '',
            loadedNodeId: '',
            content: '',
            mediaUrl: '',
            loading: true,
            error: '',
            errorKind: null,
            errorCode: null,
            errorDetail: null,
            notFound: false,
          };
        });
      }

      try {
        const resolvedProjectId = await resolveProjectIdForNodeFile(
          activePath,
          file.projectName,
          effectiveNodeId,
          selfPeerId,
        );
        if (requestId !== generationRef.current) return;

        if (!resolvedProjectId) {
          setState((prev) => ({
            ...prev,
            kind: targetKind,
            loadedPath: activePath,
            loadedNodeId: effectiveNodeId,
            loading: false,
            error: '无法解析文件所属工作区，请稍后重试',
            errorKind: 'unknown',
            errorCode: null,
            errorDetail: null,
            notFound: false,
          }));
          return;
        }

        if (targetKind === 'markdown' || targetKind === 'code') {
          const response = isRemote
            ? await api.readFile(resolvedProjectId, activePath, effectiveNodeId)
            : await api.readFile(resolvedProjectId, activePath);
          if (requestId !== generationRef.current) return;

          if (!response.ok) {
            const payload = await response.json().catch(() => null);
            const classified = classifyFileReadError(response.status, payload, { isMedia: false });
            setState((prev) => ({
              ...prev,
              kind: targetKind,
              loadedPath: activePath,
              loadedNodeId: effectiveNodeId,
              projectId: resolvedProjectId,
              loading: false,
              error: classified.message,
              errorKind: classified.kind,
              errorCode: classified.code,
              errorDetail: classified.detail ?? null,
              notFound: classified.kind === 'not_found',
            }));
            return;
          }

          const headerMeta = extractFileSnapshotMeta(response.headers, {
            ignoreContentLength: true,
          });
          const data = await readApiJson<{ content?: string; fileRev?: string | null }>(response);
          if (requestId !== generationRef.current) return;
          if (typeof data?.content !== 'string') throw new Error('无法读取文件正文');
          const text = data.content;
          const fileRev = typeof data?.fileRev === 'string' ? data.fileRev : null;
          const bodyMeta = extractFileSnapshotMeta(null, { fileRev });
          const consistency = areFileSnapshotsConsistent(headerMeta, bodyMeta);
          if (!consistency.consistent) {
            setState((prev) => ({
              ...prev,
              kind: targetKind,
              loadedPath: activePath,
              loadedNodeId: effectiveNodeId,
              projectId: resolvedProjectId,
              loading: false,
              error: FILE_CHANGED_DURING_READ_MESSAGE,
              errorKind: 'file_changed',
              errorCode: FILE_CHANGED_DURING_READ_CODE,
              errorDetail: null,
              notFound: false,
            }));
            return;
          }

          if (text.includes('\0')) {
            setState((prev) => ({
              ...prev,
              kind: 'binary',
              loadedPath: activePath,
              loadedNodeId: effectiveNodeId,
              content: '',
              fileRev,
              projectId: resolvedProjectId,
              loading: false,
              error: '',
              errorKind: null,
              errorCode: null,
              errorDetail: null,
              notFound: false,
            }));
            onLoadedRef.current?.({ filePath: activePath, fileRev, lineCount: 0 });
            return;
          }

          setState((prev) => ({
            ...prev,
            kind: targetKind,
            loadedPath: activePath,
            loadedNodeId: effectiveNodeId,
            content: text,
            fileRev,
            projectId: resolvedProjectId,
            loading: false,
            error: '',
            errorKind: null,
            errorCode: null,
            errorDetail: null,
            notFound: false,
          }));
          onLoadedRef.current?.({
            filePath: activePath,
            fileRev,
            lineCount: countTextLines(text),
          });
          return;
        }

        if (targetKind === 'binary') {
          setState((prev) => ({
            ...prev,
            kind: 'binary',
            loadedPath: activePath,
            loadedNodeId: effectiveNodeId,
            content: '',
            mediaUrl: '',
            fileRev: null,
            projectId: resolvedProjectId,
            loading: false,
            error: '',
            errorKind: null,
            errorCode: null,
            errorDetail: null,
            notFound: false,
          }));
          onLoadedRef.current?.({ filePath: activePath, fileRev: null, lineCount: 0 });
          return;
        }

        // Image / PDF / Video / Audio binary blob fetch with 403 FILE_OUTSIDE_ALLOWED_ROOTS
        // distinction, chunked mtime/size anti-tearing check, and large-image pixel/Canvas guard.
        const response = isRemote
          ? await api.readFileBlob(resolvedProjectId, activePath, {}, effectiveNodeId)
          : await api.readFileBlob(resolvedProjectId, activePath);
        if (requestId !== generationRef.current) return;

        if (!response.ok) {
          const payload = await response.json().catch(() => null);
          const classified = classifyFileReadError(response.status, payload, { isMedia: true });
          setState((prev) => ({
            ...prev,
            kind: targetKind,
            loadedPath: activePath,
            loadedNodeId: effectiveNodeId,
            projectId: resolvedProjectId,
            loading: false,
            error: classified.message,
            errorKind: classified.kind,
            errorCode: classified.code,
            errorDetail: classified.detail ?? null,
            notFound: classified.kind === 'not_found',
          }));
          return;
        }

        const guardedRead = await readChunkedResponseBytesWithGuard({
          initialResponse: response,
          fetchRangeChunk: (start, end) =>
            isRemote
              ? api.readFileBlob(
                  resolvedProjectId,
                  activePath,
                  { headers: { Range: `bytes=${start}-${end}` } },
                  effectiveNodeId,
                )
              : api.readFileBlob(resolvedProjectId, activePath, {
                  headers: { Range: `bytes=${start}-${end}` },
                }),
          isMedia: true,
        });
        if (requestId !== generationRef.current) return;

        if (!guardedRead.ok) {
          setState((prev) => ({
            ...prev,
            kind: targetKind,
            loadedPath: activePath,
            loadedNodeId: effectiveNodeId,
            projectId: resolvedProjectId,
            loading: false,
            error: guardedRead.error.message,
            errorKind: guardedRead.error.kind,
            errorCode: guardedRead.error.code,
            errorDetail: guardedRead.error.detail ?? null,
            notFound: guardedRead.error.kind === 'not_found',
          }));
          return;
        }

        const rawBytes = guardedRead.bytes;
        let previewBlob: Blob = new Blob([rawBytes.slice().buffer], {
          type: guardedRead.contentType,
        });

        if (targetKind === 'image') {
          const validation = validateImagePreviewLimits(rawBytes, {
            byteLength: rawBytes.byteLength,
          });
          if (!validation.ok) {
            setState((prev) => ({
              ...prev,
              kind: targetKind,
              loadedPath: activePath,
              loadedNodeId: effectiveNodeId,
              projectId: resolvedProjectId,
              loading: false,
              error: validation.message,
              errorKind: 'image_too_large',
              errorCode: validation.reason.toUpperCase(),
              errorDetail: validation.detail,
              notFound: false,
            }));
            return;
          }
          const bounded = await createBoundedImagePreviewBlob(previewBlob, validation.dimensions);
          if (requestId !== generationRef.current) return;
          previewBlob = bounded.blob;
        }

        const nextUrl = URL.createObjectURL(previewBlob);
        setState((prev) => {
          if (prev.mediaUrl) URL.revokeObjectURL(prev.mediaUrl);
          return {
            ...prev,
            kind: targetKind,
            loadedPath: activePath,
            loadedNodeId: effectiveNodeId,
            mediaUrl: nextUrl,
            projectId: resolvedProjectId,
            loading: false,
            error: '',
            errorKind: null,
            errorCode: null,
            errorDetail: null,
            notFound: false,
          };
        });
        onLoadedRef.current?.({ filePath: activePath, fileRev: null, lineCount: 0 });
      } catch (err) {
        if (requestId !== generationRef.current) return;
        setState((prev) => ({
          ...prev,
          kind: targetKind,
          loadedPath: activePath,
          loadedNodeId: effectiveNodeId,
          loading: false,
          error: err instanceof Error ? err.message : '读取文件失败',
          errorKind: 'unknown',
          errorCode: null,
          errorDetail: null,
          notFound: false,
        }));
      }
    },
    [activeName, activePath, effectiveNodeId, file.diffInfo, file.projectName, isRemote, selfPeerId],
  );

  const reloadTargetKey = `${effectiveNodeId}::${activePath}::${file.projectName ?? ''}::${initialKind}`;
  const isInlineDirtyForReload =
    state.loadedPath === activePath
    && state.loadedNodeId === effectiveNodeId
    && !state.loading
    && !state.error
    && localDraft !== null
    && localDraft !== state.content;
  // Tracks external reloadToken bumps so clean files silently hot-reload while dirty inline drafts pause and prompt.
  const [trackedReloadState, setTrackedReloadState] = useState({
    targetKey: reloadTargetKey,
    reloadToken,
    appliedReloadToken: reloadToken,
  });
  if (trackedReloadState.targetKey !== reloadTargetKey) {
    setTrackedReloadState({
      targetKey: reloadTargetKey,
      reloadToken,
      appliedReloadToken: reloadToken,
    });
    if (externalDiskChanged) {
      setExternalDiskChanged(false);
    }
  } else if (trackedReloadState.reloadToken !== reloadToken) {
    if (isInlineDirtyForReload) {
      setTrackedReloadState({
        targetKey: reloadTargetKey,
        reloadToken,
        appliedReloadToken: trackedReloadState.appliedReloadToken,
      });
      if (!externalDiskChanged) {
        setExternalDiskChanged(true);
      }
    } else {
      setTrackedReloadState({
        targetKey: reloadTargetKey,
        reloadToken,
        appliedReloadToken: reloadToken,
      });
    }
  }
  const appliedReloadToken = trackedReloadState.appliedReloadToken;

  useEffect(() => {
    const isSameFile = prevTargetKeyRef.current === reloadTargetKey;
    prevTargetKeyRef.current = reloadTargetKey;
    void loadDocument(isSameFile);
  }, [appliedReloadToken, loadDocument, manualReloadNonce, reloadTargetKey]);

  useEffect(() => {
    const requestId = ++gutterGenerationRef.current;
    if (initialKind !== 'code' && initialKind !== 'markdown') {
      setGitGutter({ path: activePath, nodeId: effectiveNodeId, data: null });
      return;
    }

    const fetchGutter = async () => {
      try {
        const fn = api.git?.fileGutter;
        if (typeof fn !== 'function') return;
        const response = isRemote
          ? await fn(activePath, effectiveNodeId)
          : await fn(activePath);
        if (requestId !== gutterGenerationRef.current) return;
        if (!response || !response.ok) {
          setGitGutter({ path: activePath, nodeId: effectiveNodeId, data: null });
          return;
        }
        const payload = await readApiJson<unknown>(response);
        if (requestId !== gutterGenerationRef.current) return;
        const normalized = normalizeGitGutterResponse(payload);
        setGitGutter({ path: activePath, nodeId: effectiveNodeId, data: normalized });
        if (!normalized || !normalized.isGitRepo || normalized.status === 'clean') {
          setShowGitDiff(false);
        }
      } catch {
        if (requestId !== gutterGenerationRef.current) return;
        setGitGutter({ path: activePath, nodeId: effectiveNodeId, data: null });
      }
    };

    void fetchGutter();
  }, [activePath, appliedReloadToken, effectiveNodeId, initialKind, isRemote, manualReloadNonce]);

  useEffect(() => () => {
    generationRef.current += 1;
    gutterGenerationRef.current += 1;
  }, []);

  useEffect(() => () => {
    if (state.mediaUrl) URL.revokeObjectURL(state.mediaUrl);
  }, [state.mediaUrl]);

  const isStaleDocument =
    state.loadedPath !== activePath || state.loadedNodeId !== effectiveNodeId;
  const showLoading = state.loading || isStaleDocument;
  const activeGitGutter =
    !isStaleDocument
    && gitGutter.path === activePath
    && gitGutter.nodeId === effectiveNodeId
      ? gitGutter.data
      : null;
  const hasGitChanges = Boolean(
    activeGitGutter
    && activeGitGutter.isGitRepo
    && activeGitGutter.status
    && activeGitGutter.status !== 'clean'
    && (state.kind === 'code' || state.kind === 'markdown'),
  );
  const canToggleGitDiff = Boolean(hasGitChanges && typeof activeGitGutter?.headContent === 'string');
  const isShowingGitDiff = Boolean(showGitDiff && canToggleGitDiff);
  const isHtmlFile = !showLoading && !state.error && state.kind === 'code' && isHtmlFileName(activeName, activePath);
  const isHtmlPreview = isHtmlFile && htmlViewMode === 'preview' && !isShowingGitDiff;
  const isCsvFile = !showLoading && !state.error && state.kind === 'code' && isCsvFileName(activeName, activePath);
  // Only a successful text read may enter inline edit or launch Neovim. Unknown extensions and empty files
  // pass the same binary check. Disk refreshes never replay a navigation request.
  const isEditableTextFile = primaryEditor && !showLoading && !state.error && state.kind === initialKind
    && (state.kind === 'code' || state.kind === 'markdown')
    && !isHtmlPreview;
  const effectiveViewMode: FileViewerMode = !primaryEditor
    ? 'preview'
    : viewMode === 'split' && state.kind !== 'markdown'
      ? 'preview'
      : viewMode;
  const isNeovimMode = primaryEditor && effectiveViewMode === 'neovim';
  const editable = isNeovimMode && isEditableTextFile;
  const target = useMemo(() => editable
    ? { path: activePath, nodeId: effectiveNodeId, line: targetLine, requestId }
    : null, [editable, activePath, effectiveNodeId, targetLine, requestId]);
  const canSplit = editable && state.kind === 'markdown' && /\.md$/i.test(activePath);
  const previewEnabled = canSplit && isActive && layout !== 'edit' && !isShowingGitDiff && !markdownSourceView;
  const editor = useEditorTerminalSync(
    target,
    onEditorFileChanged,
    () => {
      if (isStandalone) setManualReloadNonce((prev) => prev + 1);
    },
    reloadToken + manualReloadNonce,
    isNeovimMode && !file.diffInfo ? { nodeId: effectiveNodeId, path: activePath } : undefined,
    previewEnabled,
  );
  const showInlineEditorOnly =
    isEditableTextFile && !isShowingGitDiff && effectiveViewMode === 'edit';
  const showInlineMarkdownSplit =
    isEditableTextFile && !isShowingGitDiff && state.kind === 'markdown' && effectiveViewMode === 'split';
  const isCsvTablePreview =
    isCsvFile && !csvRawView && !isShowingGitDiff && effectiveViewMode === 'preview';
  const showEditor = isNeovimMode
    && (editable || Boolean(editor.view?.blockedPath))
    && !editor.view?.hint
    && !formatted
    && !isShowingGitDiff
    && !isHtmlPreview;
  const blockedPath = showEditor ? editor.view?.blockedPath : undefined;
  const displayPath = blockedPath || activePath;
  const restoringPath = displayPath !== activePath;
  const neovimSplit = canSplit && showEditor && editor.view?.id && !restoringPath
    && (layout === 'columns' || layout === 'rows') ? layout : null;
  const split = showInlineMarkdownSplit ? 'columns' : neovimSplit;
  // Inline draft content shown across edit, live split, and preview without mutating disk snapshot `state.content`.
  const effectiveEditableContent = localDraft !== null ? localDraft : state.content;
  const isInlineDirty =
    !showLoading
    && !state.error
    && localDraft !== null
    && localDraft !== state.content;
  // Never merge live text into state.content. Downloads, Git and read-only source use saved bytes.
  const preview = previewEnabled && !restoringPath && editor.preview?.nodeId === effectiveNodeId
    && editor.preview.filePath === activePath ? editor.preview : null;
  const live = preview && 'content' in preview ? preview : null;
  const markdown = isNeovimMode ? (live?.content ?? state.content) : effectiveEditableContent;
  const previewError = preview && 'code' in preview ? preview.code : null;
  const fallbackNotice = previewError === 'PREVIEW_TOO_LARGE'
    ? '正文超过 1 MiB，当前显示已保存版本。请保存后刷新。'
    : previewError || editor.view?.hint
      ? '实时预览不可用，当前显示已保存版本。请保存后刷新。'
      : '正在连接实时预览，当前显示已保存版本。';
  const hasHeadings = useMemo(
    () =>
      !isStaleDocument
      && !showEditor
      && !showInlineEditorOnly
      && !showInlineMarkdownSplit
      && state.kind === 'markdown'
      && extractMarkdownOutline(markdown).length > 0,
    [isStaleDocument, markdown, showEditor, showInlineEditorOnly, showInlineMarkdownSplit, state.kind],
  );
  const breadcrumbSegments = useMemo(
    () => buildBreadcrumbSegments(displayPath, activeName),
    [displayPath, activeName],
  );
  // In primaryEditor preview/split modes, omit terminal jump handler so double-clicking preserves native word selection.
  const onOpenInTerminal: FileReadOnlyViewerProps['onOpenInTerminal'] = primaryEditor
    ? (isNeovimMode && editable
        ? ({ line }) => {
            setShowGitDiff(false);
            setLayout('edit');
            editor.retry(line);
          }
        : undefined)
    : openFromPreview;
  const syncMatchesFile = Boolean(syncState && (!syncState.activeFilePath || pathsMatch(syncState.activeFilePath, activePath)));
  const isModifiedWaiting = Boolean(
    (isNeovimMode && (editor.view?.modified || live?.modified))
    || (syncMatchesFile && syncState?.modified),
  );
  const syncedActiveLine = isModifiedWaiting ? null
    : (isNeovimMode ? editor.view?.line : undefined) ?? (syncMatchesFile ? syncState?.activeLine : targetLine) ?? null;
  const quoteViewKey = `${effectiveNodeId}::${activePath}::${showGitDiff ? 1 : 0}::${markdownSourceView ? 1 : 0}::${csvRawView ? 1 : 0}::${effectiveViewMode}::${layout}::${isActive ? 1 : 0}`;
  const [trackedQuoteViewKey, setTrackedQuoteViewKey] = useState(quoteViewKey);
  if (trackedQuoteViewKey !== quoteViewKey) {
    setTrackedQuoteViewKey(quoteViewKey);
    if (activeQuoteBar !== null) {
      setActiveQuoteBar(null);
    }
  }
  const visibleQuoteBar =
    activeQuoteBar && activeQuoteBar.viewKey === quoteViewKey ? activeQuoteBar : null;
  const followEnabled = (isNeovimMode && primaryEditor) || Boolean(syncState?.followEnabled);
  const canOpenInTerminal = !primaryEditor && isEditableInTerminalKind(state.kind) && Boolean(openFromPreview);
  const canQuoteTextContent =
    isActive
    && !showLoading
    && !state.error
    && !isHtmlPreview
    && !showInlineEditorOnly
    && (isShowingGitDiff || state.kind === 'code' || state.kind === 'diff' || state.kind === 'markdown')
    && (Boolean(split) || !(showEditor && editor.view?.id));
  const canFindInViewer = canQuoteTextContent;

  const switchViewMode = useCallback(
    (nextMode: FileViewerMode) => {
      setViewMode(nextMode);
      setShowGitDiff(false);
      setMarkdownSourceView(false);
      if (nextMode === 'preview') {
        setCsvRawView(false);
      }
      if (nextMode === 'neovim') {
        setLayout('edit');
      }
      onViewModeChange?.({
        filePath: activePath,
        nodeId: effectiveNodeId,
        mode: nextMode,
      });
    },
    [activePath, effectiveNodeId, onViewModeChange],
  );

  const handleInlineDraftChange = useCallback(
    (nextValue: string) => {
      const nextDirty = nextValue !== state.content;
      const storedDraft = nextDirty ? nextValue : null;
      localDraftRef.current = storedDraft;
      setLocalDraft(storedDraft);
      setInlineJustSaved(false);
      setInlineSaveError('');
      onDraftChange?.({
        filePath: activePath,
        nodeId: effectiveNodeId,
        draft: storedDraft,
        isDirty: nextDirty,
      });
    },
    [activePath, effectiveNodeId, onDraftChange, state.content],
  );

  const hasDeferredDiskReload =
    externalDiskChanged || trackedReloadState.appliedReloadToken !== trackedReloadState.reloadToken;

  const handleInlineDiscard = useCallback(() => {
    localDraftRef.current = null;
    setLocalDraft(null);
    setInlineJustSaved(false);
    setInlineSaveError('');
    onDraftChange?.({
      filePath: activePath,
      nodeId: effectiveNodeId,
      draft: null,
      isDirty: false,
    });
    if (hasDeferredDiskReload) {
      setExternalDiskChanged(false);
      setTrackedReloadState((prev) => ({ ...prev, appliedReloadToken: prev.reloadToken }));
      setManualReloadNonce((prev) => prev + 1);
    }
  }, [activePath, effectiveNodeId, hasDeferredDiskReload, onDraftChange]);

  const handleReloadFromDisk = useCallback(() => {
    localDraftRef.current = null;
    setLocalDraft(null);
    setInlineJustSaved(false);
    setInlineSaveError('');
    setExternalDiskChanged(false);
    setTrackedReloadState((prev) => ({ ...prev, appliedReloadToken: prev.reloadToken }));
    onDraftChange?.({
      filePath: activePath,
      nodeId: effectiveNodeId,
      draft: null,
      isDirty: false,
    });
    setManualReloadNonce((prev) => prev + 1);
  }, [activePath, effectiveNodeId, onDraftChange]);

  const handleKeepCurrentDraft = useCallback(() => {
    setExternalDiskChanged(false);
  }, []);

  const handleInlineSave = useCallback(async () => {
    if (inlineSaving || !isInlineDirty) return;
    const savePath = activePath;
    const saveNodeId = effectiveNodeId;
    const contentToSave = effectiveEditableContent;
    setInlineSaving(true);
    setInlineSaveError('');

    try {
      const resolvedProjectId =
        state.projectId
        || (await resolveProjectIdForNodeFile(savePath, file.projectName, saveNodeId, selfPeerId));
      if (!resolvedProjectId) {
        throw new Error('无法解析文件所属工作区');
      }

      const response = await api.saveFile(resolvedProjectId, savePath, contentToSave, saveNodeId);
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(readApiErrorMessage(payload) || `保存失败 (${response.status})`);
      }

      const stillOnSameFile =
        activeTargetRef.current.path === savePath && activeTargetRef.current.nodeId === saveNodeId;
      if (stillOnSameFile) {
        setState((prev) =>
          prev.loadedPath === savePath && prev.loadedNodeId === saveNodeId
            ? { ...prev, content: contentToSave, projectId: resolvedProjectId }
            : prev,
        );
        const unchangedDuringSave = localDraftRef.current === contentToSave;
        if (unchangedDuringSave) {
          localDraftRef.current = null;
          setLocalDraft(null);
          setInlineJustSaved(true);
          onDraftChange?.({
            filePath: savePath,
            nodeId: saveNodeId,
            draft: null,
            isDirty: false,
          });
        }
        setExternalDiskChanged(false);
        setTrackedReloadState((prev) => ({ ...prev, appliedReloadToken: prev.reloadToken }));
      }
      // Background tabs reconcile dirty state conditionally via onSaved (comparing saved content against latest draft).
      onSaved?.({ filePath: savePath, nodeId: saveNodeId, content: contentToSave });
    } catch (err) {
      if (activeTargetRef.current.path === savePath && activeTargetRef.current.nodeId === saveNodeId) {
        setInlineSaveError(err instanceof Error ? err.message : '保存失败，请重试');
      }
    } finally {
      if (activeTargetRef.current.path === savePath && activeTargetRef.current.nodeId === saveNodeId) {
        setInlineSaving(false);
      }
    }
  }, [
    activePath,
    effectiveEditableContent,
    effectiveNodeId,
    file.projectName,
    inlineSaving,
    isInlineDirty,
    onDraftChange,
    onSaved,
    selfPeerId,
    state.projectId,
  ]);

  useEffect(() => {
    if (!isActive || (!showInlineEditorOnly && !showInlineMarkdownSplit)) return undefined;
    const handleSaveShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key !== 's' && event.key !== 'S') return;
      if (isImeComposingEvent(event)) return;
      const targetEl = event.target instanceof HTMLElement ? event.target : null;
      if (
        targetEl?.closest('.xterm')
        || targetEl?.closest('[role="dialog"]')
        || targetEl?.closest('[role="alertdialog"]')
        || targetEl?.closest('[data-testid="group-chat-panel"]')
      ) {
        return;
      }
      event.preventDefault();
      if (isInlineDirty && !inlineSaving) {
        void handleInlineSave();
      }
    };
    window.addEventListener('keydown', handleSaveShortcut);
    return () => window.removeEventListener('keydown', handleSaveShortcut);
  }, [handleInlineSave, inlineSaving, isActive, isInlineDirty, showInlineEditorOnly, showInlineMarkdownSplit]);
  const findFileKey = `${effectiveNodeId}::${activePath}`;
  const currentFindActiveKey = `${findFileKey}::${isActive ? 1 : 0}::${canFindInViewer ? 1 : 0}`;
  // Tracks active file/tab/view eligibility to auto-close the find bar on switches, HTML preview, or keep-alive backgrounding.
  const [trackedFindActiveKey, setTrackedFindActiveKey] = useState(currentFindActiveKey);
  if (trackedFindActiveKey !== currentFindActiveKey) {
    setTrackedFindActiveKey(currentFindActiveKey);
    if (findOpenFileKey !== null) {
      setFindOpenFileKey(null);
    }
  }
  const isFindBarVisible = Boolean(canFindInViewer && findOpenFileKey === findFileKey);

  const subscribeFindMatchCount = useCallback((listener: () => void) => {
    findMatchListenersRef.current.add(listener);
    return () => {
      findMatchListenersRef.current.delete(listener);
    };
  }, []);
  const findMatchCount = useSyncExternalStore(
    subscribeFindMatchCount,
    () => findMatchCountRef.current,
    () => 0,
  );
  const effectiveFindActiveIndex =
    findMatchCount > 0
      ? ((findActiveIndex % findMatchCount) + findMatchCount) % findMatchCount
      : -1;

  const openFindBar = useCallback(() => {
    if (!canFindInViewer) return;
    if (findOpenFileKey !== findFileKey) {
      setFindActiveIndex(0);
      if (typeof document !== 'undefined') {
        findPreviousFocusRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
    }
    setFindOpenFileKey(findFileKey);
    setFindFocusToken((prev) => prev + 1);
  }, [canFindInViewer, findFileKey, findOpenFileKey]);

  const closeFindBar = useCallback(
    (reason: 'escape' | 'button') => {
      setFindOpenFileKey(null);
      clearTextSearchHighlights(viewerHighlightOwnerId);
      const previousFocus = findPreviousFocusRef.current;
      findPreviousFocusRef.current = null;
      if (reason === 'escape' || reason === 'button') {
        restoreFocusSafely(previousFocus, findTriggerBtnRef.current);
      }
    },
    [viewerHighlightOwnerId],
  );

  const handleFindQueryChange = useCallback((nextValue: string) => {
    setFindQuery(nextValue);
    setFindActiveIndex(0);
  }, []);

  const handleToggleFindCaseSensitive = useCallback(() => {
    setFindCaseSensitive((prev) => !prev);
    setFindActiveIndex(0);
  }, []);

  const handleFindNext = useCallback(() => {
    const total = findRangesRef.current.length;
    if (total <= 0) return;
    setFindActiveIndex((prev) => ((prev % total) + total + 1) % total);
  }, []);

  const handleFindPrev = useCallback(() => {
    const total = findRangesRef.current.length;
    if (total <= 0) return;
    setFindActiveIndex((prev) => ((prev % total) + total - 1) % total);
  }, []);

  useEffect(() => {
    if (!canFindInViewer) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key !== 'f' && event.key !== 'F') return;
      if (isImeComposingEvent(event)) return;

      const targetEl = event.target instanceof HTMLElement ? event.target : null;
      const activeEl =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      const insideOwnFindBar = Boolean(
        targetEl?.closest('[data-testid="file-viewer-find-bar"]')
        || activeEl?.closest('[data-testid="file-viewer-find-bar"]'),
      );
      if (!insideOwnFindBar) {
        const hasBlockingModalLayer =
          getOverlayStackSnapshot().some(
            (layer) => layer.kind === 'dialog' || layer.kind === 'lightbox',
          )
          || (typeof document !== 'undefined'
            && Boolean(document.querySelector('[role="dialog"], [role="alertdialog"]')));
        if (
          hasBlockingModalLayer
          || isViewerFindShortcutBlockedElement(targetEl)
          || isViewerFindShortcutBlockedElement(activeEl)
        ) {
          return;
        }
      }

      event.preventDefault();
      openFindBar();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [canFindInViewer, openFindBar]);

  useLayoutEffect(() => {
    const notifyMatchCount = (nextCount: number) => {
      if (findMatchCountRef.current !== nextCount) {
        findMatchCountRef.current = nextCount;
        for (const listener of Array.from(findMatchListenersRef.current)) {
          listener();
        }
      }
    };

    if (!isFindBarVisible || showLoading || !findQuery || !readerContainerRef.current) {
      findRangesRef.current = [];
      clearTextSearchHighlights(viewerHighlightOwnerId);
      notifyMatchCount(0);
      return () => clearTextSearchHighlights(viewerHighlightOwnerId);
    }

    const ranges = collectTextSearchMatches(readerContainerRef.current, findQuery, {
      caseSensitive: findCaseSensitive,
      shouldSkipElement: shouldSkipViewerSearchElement,
    });
    findRangesRef.current = ranges;
    const nextTotal = ranges.length;
    const resolvedActive =
      nextTotal > 0 ? ((findActiveIndex % nextTotal) + nextTotal) % nextTotal : -1;

    applyTextSearchHighlights({
      ownerId: viewerHighlightOwnerId,
      ranges,
      activeIndex: resolvedActive,
    });
    if (resolvedActive >= 0) {
      scrollSearchRangeIntoView(ranges[resolvedActive]);
    }
    notifyMatchCount(nextTotal);

    return () => clearTextSearchHighlights(viewerHighlightOwnerId);
  }, [
    activeGitGutter?.headContent,
    csvRawView,
    file.diffInfo,
    findActiveIndex,
    findCaseSensitive,
    findQuery,
    isFindBarVisible,
    layout,
    markdown,
    markdownSourceView,
    showGitDiff,
    showLoading,
    state.content,
    state.kind,
    state.loadedNodeId,
    state.loadedPath,
    viewerHighlightOwnerId,
  ]);

  const clearQuoteTimer = useCallback(() => {
    if (quoteShowTimerRef.current !== null) {
      window.clearTimeout(quoteShowTimerRef.current);
      quoteShowTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!isActive) {
      clearQuoteTimer();
    }
  }, [clearQuoteTimer, isActive]);

  const dismissQuoteBar = useCallback(
    (clearSelection = false) => {
      clearQuoteTimer();
      setActiveQuoteBar(null);
      setClearLineSelectionNonce((prev) => prev + 1);
      if (clearSelection && typeof window !== 'undefined') {
        try {
          window.getSelection()?.removeAllRanges();
        } catch {
          // Ignore selection clearing failures.
        }
      }
    },
    [clearQuoteTimer],
  );

  useEffect(() => {
    if (!canQuoteTextContent || visibleQuoteBar?.mode !== 'selection') return undefined;
    const handleSelectionChange = () => {
      const container = readerContainerRef.current;
      const selection = window.getSelection();
      if (
        !container
        || !selection
        || selection.isCollapsed
        || selection.rangeCount === 0
      ) {
        setActiveQuoteBar((prev) => (prev?.mode === 'selection' ? null : prev));
        return;
      }
      const range = selection.getRangeAt(0);
      if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
        setActiveQuoteBar((prev) => (prev?.mode === 'selection' ? null : prev));
      }
    };
    document.addEventListener('selectionchange', handleSelectionChange);
    return () => document.removeEventListener('selectionchange', handleSelectionChange);
  }, [canQuoteTextContent, visibleQuoteBar?.mode]);

  const handleReaderMouseDown = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!canQuoteTextContent) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-quote-ignore="true"]')) return;
      clearQuoteTimer();
      if (event.detail >= 2) {
        suppressQuoteUntilRef.current = Date.now() + QUOTE_DBLCLICK_SUPPRESS_MS;
        setActiveQuoteBar((prev) => (prev?.mode === 'selection' ? null : prev));
        return;
      }
      setActiveQuoteBar((prev) => (prev?.mode === 'selection' ? null : prev));
    },
    [canQuoteTextContent, clearQuoteTimer],
  );

  const handleReaderDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-quote-ignore="true"]')) return;
      clearQuoteTimer();
      suppressQuoteUntilRef.current = Date.now() + QUOTE_DBLCLICK_SUPPRESS_MS;
      setActiveQuoteBar((prev) => (prev?.mode === 'selection' ? null : prev));
    },
    [clearQuoteTimer],
  );

  const handleReaderMouseUp = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!canQuoteTextContent) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-quote-ignore="true"]')) return;
      clearQuoteTimer();
      if (event.detail >= 2 || Date.now() < suppressQuoteUntilRef.current) {
        setActiveQuoteBar((prev) => (prev?.mode === 'selection' ? null : prev));
        return;
      }
      const quotePath = state.loadedPath || activePath;
      quoteShowTimerRef.current = window.setTimeout(() => {
        quoteShowTimerRef.current = null;
        if (Date.now() < suppressQuoteUntilRef.current) {
          return;
        }
        const extracted = extractSelectionQuoteFromContainer(readerContainerRef.current, quotePath);
        if (!extracted) {
          setActiveQuoteBar((prev) => (prev?.mode === 'selection' ? null : prev));
          return;
        }
        setClearLineSelectionNonce((prev) => prev + 1);
        setActiveQuoteBar({
          viewKey: quoteViewKey,
          quote: {
            text: extracted.text,
            filePath: extracted.filePath,
            ...(extracted.startLine !== undefined ? { startLine: extracted.startLine } : {}),
            ...(extracted.endLine !== undefined ? { endLine: extracted.endLine } : {}),
          },
          position: extracted.anchorPosition,
          mode: 'selection',
        });
      }, QUOTE_FLOAT_SHOW_DELAY_MS);
    },
    [activePath, canQuoteTextContent, clearQuoteTimer, quoteViewKey, state.loadedPath],
  );

  const handleLineSelectionQuote = useCallback(
    (payload: CodeLineSelectionQuote | null) => {
      clearQuoteTimer();
      if (!payload) {
        setActiveQuoteBar((prev) => (prev?.mode === 'lines' ? null : prev));
        return;
      }
      const container = readerContainerRef.current;
      let top = 12;
      let left = 72;
      if (container && payload.anchorElement) {
        const containerRect = container.getBoundingClientRect();
        const anchorRect = payload.anchorElement.getBoundingClientRect();
        const hasRealRect =
          anchorRect.width > 0 || anchorRect.height > 0 || anchorRect.top !== 0;
        if (hasRealRect) {
          top = Math.max(8, anchorRect.top - containerRect.top + container.scrollTop - 38);
          left = Math.max(64, Math.min(84, Math.max(64, container.clientWidth - 260)));
        }
      }
      setActiveQuoteBar({
        viewKey: quoteViewKey,
        quote: {
          filePath: payload.filePath,
          startLine: payload.startLine,
          endLine: payload.endLine,
          text: payload.text,
        },
        position: { top, left },
        mode: 'lines',
      });
    },
    [clearQuoteTimer, quoteViewKey],
  );

  const handleSendActiveQuoteToChat = useCallback(() => {
    if (!visibleQuoteBar) return;
    dispatchQuoteToChat(visibleQuoteBar.quote);
    dismissQuoteBar(true);
  }, [dismissQuoteBar, visibleQuoteBar]);

  const handleStageActiveQuote = useCallback(() => {
    if (!visibleQuoteBar) return;
    addStagedQuote(visibleQuoteBar.quote);
    dismissQuoteBar(true);
  }, [dismissQuoteBar, visibleQuoteBar]);

  const handleDownload = async () => {
    setMoreMenuOpen(false);
    let url = state.mediaUrl;
    let transient = false;
    if (!url) {
      if (state.kind === 'markdown' || state.kind === 'code' || state.kind === 'diff') {
        url = URL.createObjectURL(new Blob([state.content], { type: 'text/plain;charset=utf-8' }));
        transient = true;
      } else if (state.projectId) {
        const res = isRemote
          ? await api.readFileBlob(state.projectId, activePath, {}, effectiveNodeId)
          : await api.readFileBlob(state.projectId, activePath);
        if (!res.ok) return;
        url = URL.createObjectURL(await res.blob());
        transient = true;
      }
    }
    if (!url) return;
    const anchor = window.document.createElement('a');
    anchor.href = url;
    anchor.download = activeName;
    anchor.click();
    if (transient) {
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };

  const handleCopyPath = async () => {
    setMoreMenuOpen(false);
    if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
      return;
    }
    try {
      await navigator.clipboard.writeText(activePath);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    } catch {
      // Ignore clipboard denials in non-secure contexts.
    }
  };

  const handleOpenStandaloneTab = () => {
    setMoreMenuOpen(false);
    const url = new URL('/editor', window.location.origin);
    url.searchParams.set('path', activePath);
    if (state.projectId) url.searchParams.set('projectId', state.projectId);
    if (isRemote) url.searchParams.set('nodeId', effectiveNodeId);
    if (syncedActiveLine && syncedActiveLine > 0) url.searchParams.set('line', String(syncedActiveLine));
    window.open(url.href, '_blank', 'noopener,noreferrer');
  };

  const handleOpenHtmlInBrowser = () => {
    if (!state.projectId) return;
    setMoreMenuOpen(false);
    const url = api.fileTree.getHtmlPreviewUrl(
      state.projectId,
      activePath,
      isRemote ? effectiveNodeId : undefined,
    );
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const handleLocateInTree = () => {
    setMoreMenuOpen(false);
    requestRevealFileInTree({
      filePath: activePath,
      nodeId: effectiveNodeId,
    });
  };

  const handleTerminalButtonClick = () => {
    if (!onOpenInTerminal) return;
    onOpenInTerminal({
      filePath: activePath,
      line: syncedActiveLine && syncedActiveLine > 0 ? syncedActiveLine : 1,
      source: 'button',
    });
  };

  return (
    <div
      data-testid="file-readonly-viewer"
      data-file-kind={state.kind}
      data-file-path={displayPath}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-[var(--surface-chat)] text-foreground"
    >
      {/* Minimal single-row header matching DESIGN.md (r2-read.png / r2-nvim.png) */}
      {!hideHeader && (
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-4">
        {/* Left: Back button + single-line breadcrumb path + remote node pill */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {onBack && (
            <>
              <button
                type="button"
                data-testid="file-viewer-back-btn"
                title={backLabel ? `返回 ${backLabel}` : '返回'}
                aria-label={backLabel ? `返回 ${backLabel}` : '返回'}
                onClick={onBack}
                className="inline-flex h-7 shrink-0 items-center gap-1 px-1.5 text-xs text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                {backLabel && <span className="hidden max-w-[110px] truncate sm:inline">{backLabel}</span>}
              </button>
              <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-[var(--surface-divider)]" />
            </>
          )}

          <nav
            aria-label="文件路径"
            data-testid="file-viewer-breadcrumb"
            title={displayPath}
            className="flex min-w-0 items-center gap-1 overflow-hidden text-[12.5px]"
          >
            {breadcrumbSegments.map((segment, index) => {
              const isLast = index === breadcrumbSegments.length - 1;
              return (
                <span
                  key={`${segment}-${index}`}
                  className={`inline-flex min-w-0 items-center gap-1 ${isLast ? 'shrink-0' : 'truncate'}`}
                >
                  {index > 0 && (
                    <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/50" />
                  )}
                  <span
                    className={
                      isLast
                        ? 'font-semibold text-foreground'
                        : 'truncate text-muted-foreground'
                    }
                  >
                    {segment}
                  </span>
                </span>
              );
            })}
          </nav>

          {isRemote && (
            <span
              data-testid="file-viewer-remote-node-badge"
              className="shrink-0 bg-[var(--gba-warm)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--gba-gold-text)]"
            >
              {remoteNodeLabel}
            </span>
          )}
        </div>

        {/* Layout, connection status and file actions */}
        <div className="flex shrink-0 items-center gap-2">
          {!restoringPath && hasGitChanges && activeGitGutter && (
            <button
              type="button"
              data-testid="file-viewer-git-diff-toggle"
              data-git-status={activeGitGutter.status}
              aria-pressed={isShowingGitDiff}
              disabled={!canToggleGitDiff}
              title={
                !canToggleGitDiff
                  ? 'HEAD 原文超过 256KB 或为二进制，暂不支持原地 Diff'
                  : isShowingGitDiff
                    ? '点击返回正常预览'
                    : '点击原地对比 HEAD 变更'
              }
              onClick={() => {
                if (!canToggleGitDiff) return;
                setShowGitDiff((prev) => !prev);
              }}
              className={`inline-flex h-7 items-center gap-1.5 px-2 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                isShowingGitDiff
                  ? 'bg-primary/15 font-medium text-primary hover:bg-primary/20'
                  : 'bg-[var(--surface-bubble)] text-foreground hover:bg-[var(--surface-hover)]'
              }`}
            >
              <GitCompare className="h-3.5 w-3.5 shrink-0" />
              {activeGitGutter.status === 'untracked' ? (
                <span className="tabular-nums">
                  未跟踪
                  {activeGitGutter.additions > 0 && (
                    <span className="ml-1 font-medium text-emerald-600 dark:text-emerald-400">
                      +{activeGitGutter.additions}
                    </span>
                  )}
                </span>
              ) : (
                <span className="tabular-nums">
                  Git 改动 (
                  <span className="font-medium text-emerald-600 dark:text-emerald-400">
                    +{activeGitGutter.additions}
                  </span>
                  {' '}
                  <span className="font-medium text-rose-600 dark:text-rose-400">
                    -{activeGitGutter.deletions}
                  </span>
                  )
                </span>
              )}
            </button>
          )}

          {/* Orca-style segmented view mode switcher (Preview / Edit / Split) + standalone Neovim opt-in */}
          {!restoringPath && isEditableTextFile && !isShowingGitDiff && (
            <div className="flex items-center gap-1.5">
              <div
                role="group"
                aria-label="视图模式切换"
                data-testid="file-viewer-mode-switcher"
                className="inline-flex h-7 items-center border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-0.5"
              >
                <button
                  type="button"
                  data-testid="file-viewer-mode-preview"
                  aria-pressed={effectiveViewMode === 'preview'}
                  onClick={() => switchViewMode('preview')}
                  className={`inline-flex h-6 items-center gap-1 px-2 text-xs transition-colors ${
                    effectiveViewMode === 'preview'
                      ? 'bg-[var(--surface-card)] font-medium text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>预览</span>
                </button>
                <button
                  type="button"
                  data-testid="file-viewer-mode-edit"
                  aria-pressed={effectiveViewMode === 'edit'}
                  onClick={() => switchViewMode('edit')}
                  className={`inline-flex h-6 items-center gap-1 px-2 text-xs transition-colors ${
                    effectiveViewMode === 'edit'
                      ? 'bg-[var(--surface-card)] font-medium text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Pencil className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>编辑</span>
                </button>
                {state.kind === 'markdown' && (
                  <button
                    type="button"
                    data-testid="file-viewer-mode-split"
                    aria-pressed={effectiveViewMode === 'split'}
                    onClick={() => switchViewMode('split')}
                    className={`inline-flex h-6 items-center gap-1 px-2 text-xs transition-colors ${
                      effectiveViewMode === 'split'
                        ? 'bg-[var(--surface-card)] font-medium text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <Columns2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>分屏</span>
                  </button>
                )}
              </div>

              <button
                type="button"
                data-testid="file-viewer-neovim-btn"
                aria-pressed={isNeovimMode}
                title={isNeovimMode ? '退出 Neovim，返回预览模式' : '使用 Neovim 终端编辑器打开'}
                onClick={() => switchViewMode(isNeovimMode ? 'preview' : 'neovim')}
                className={`inline-flex h-7 items-center gap-1 border px-2 text-xs font-medium transition-colors ${
                  isNeovimMode
                    ? 'border-[var(--gba-brand)] bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] text-primary'
                    : 'border-[var(--surface-hairline)] bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                }`}
              >
                <Terminal className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Neovim</span>
              </button>
            </div>
          )}

          {!restoringPath && isNeovimMode && canSplit && editor.view?.id && !isShowingGitDiff && (
            <div role="group" aria-label="Markdown 分屏" className="flex items-center gap-0.5">
              {(['columns', 'rows'] as const).map((direction) => {
                const Icon = direction === 'columns' ? Columns2 : Rows2;
                const label = direction === 'columns' ? '左右分屏' : '上下分屏';
                return (
                  <button
                    key={direction}
                    type="button"
                    data-testid={`file-viewer-split-${direction}`}
                    title={neovimSplit === direction ? '关闭分屏，返回编辑' : label}
                    aria-label={label}
                    aria-pressed={neovimSplit === direction}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setMarkdownSourceView(false);
                      setLayout(neovimSplit === direction ? 'edit' : direction);
                    }}
                    className="inline-flex h-7 w-7 items-center justify-center text-muted-foreground hover:bg-[var(--surface-hover)] aria-pressed:bg-primary/15 aria-pressed:text-primary"
                  >
                    <Icon className="h-4 w-4" />
                  </button>
                );
              })}
            </div>
          )}
          {!restoringPath && isNeovimMode && editable && editor.view?.id && state.kind === 'markdown' && !isShowingGitDiff && (
            <button
              type="button"
              data-testid="file-viewer-format-toggle"
              aria-pressed={formatted}
              title={formatted ? '返回 Neovim' : '全屏预览 Markdown 排版'}
              className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1.5 px-2 text-xs"
              onClick={() => {
                setMarkdownSourceView(false);
                setLayout(formatted ? 'edit' : 'preview');
              }}
            >
              {formatted ? <Terminal className="h-3.5 w-3.5" /> : <FileText className="h-3.5 w-3.5" />}
              {formatted ? '返回 Neovim' : '排版'}
            </button>
          )}
          {!restoringPath && isCsvFile && csvRawView && !isShowingGitDiff && effectiveViewMode === 'preview' && (
            <button
              type="button"
              data-testid="file-viewer-csv-table-btn"
              title="返回表格视图"
              onClick={() => setCsvRawView(false)}
              className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1.5 px-2 text-xs font-medium"
            >
              <Table2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>表格视图</span>
            </button>
          )}
          {!showEditor && !showInlineEditorOnly && !showInlineMarkdownSplit && state.kind === 'markdown' && !markdownSourceView && !isShowingGitDiff && hasHeadings && (
            <button
              type="button"
              data-testid="file-viewer-outline-toggle"
              aria-pressed={showOutline}
              title={showOutline ? '收起本页目录' : '显示本页目录'}
              onClick={() => setShowOutline((prev) => !prev)}
              className={`inline-flex h-7 items-center gap-1 px-2 text-xs transition-colors ${
                showOutline
                  ? 'bg-[var(--surface-bubble)] font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
            >
              <ListTree className="h-3.5 w-3.5" />
              <span>大纲</span>
            </button>
          )}

          {/* Sync status pill: modified waiting / Vim fallback / missing editor hint / connecting */}
          {isNeovimMode && editor.view?.hint ? (
            <button
              type="button"
              data-testid="file-viewer-editor-retry"
              title={editor.view.hint}
              onClick={() => {
                setLayout('edit');
                setShowGitDiff(false);
                editor.retry(targetLine);
              }}
              className="inline-flex h-7 items-center gap-1 bg-[var(--gba-warm)] px-2 text-xs text-[var(--gba-gold-text)]"
            >
              <RefreshCw className="h-3.5 w-3.5" /> 只读 · 重试 Neovim
            </button>
          ) : isModifiedWaiting ? (
            <span
              data-testid="file-viewer-sync-status"
              data-sync-state="modified"
              title="Neovim 有未保存修改，下载和 Git 对比使用已保存的版本"
              className="inline-flex h-7 items-center gap-1 bg-[var(--gba-warm)] px-2 text-[11.5px] font-medium text-[var(--gba-gold-text)]"
            >
              {primaryEditor ? '未保存' : '等待保存'}
            </span>
          ) : isInlineDirty && effectiveViewMode === 'preview' ? (
            <span
              data-testid="file-viewer-inline-dirty-pill"
              title="当前标签有未保存的行内草稿修改"
              className="inline-flex h-7 items-center gap-1 bg-[var(--gba-warm)] px-2 text-[11.5px] font-medium text-[var(--gba-gold-text)]"
            >
              未保存草稿
            </span>
          ) : syncState?.status === 'connecting' ? (
            <span
              data-testid="file-viewer-sync-status"
              data-sync-state="connecting"
              className="inline-flex h-7 items-center gap-1.5 bg-[var(--surface-bubble)] px-2 text-[11.5px] text-muted-foreground"
            >
              <PixelBusyMatrix className="h-2.5 w-2.5" />
              <span>同步中</span>
            </span>
          ) : syncState?.editor === 'vim' && syncState.status === 'connected' ? (
            <span
              data-testid="file-viewer-sync-status"
              data-sync-state="vim"
              className="inline-flex h-7 items-center bg-[var(--surface-bubble)] px-2 text-[11.5px] text-muted-foreground"
            >
              Vim · 保存刷新
            </span>
          ) : (syncState?.editor === 'none' || syncState?.hint) ? (
            <span
              data-testid="file-viewer-sync-hint"
              className="inline-flex h-7 max-w-[220px] items-center truncate bg-[var(--gba-warm)] px-2 text-[11.5px] text-[var(--gba-gold-text)]"
              title={syncState.hint || '当前节点未检测到 Neovim 或 Vim，保持只读预览'}
            >
              {syncState.hint || '未检测到 Neovim / Vim'}
            </span>
          ) : null}

          {/* Terminal Edit CTA (strictly omitted for Image / PDF / Video / Audio / Binary) */}
          {canOpenInTerminal && !(syncState?.editor === 'nvim' && syncState.status === 'connected') && (
            <button
              type="button"
              data-testid="file-viewer-open-terminal-btn"
              onClick={handleTerminalButtonClick}
              className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium text-primary"
            >
              <Terminal className="h-3.5 w-3.5 shrink-0" />
              <span>终端编辑</span>
            </button>
          )}

          {!restoringPath && isHtmlFile && !isShowingGitDiff && (
            <div className="flex items-center gap-1.5">
              <div
                role="group"
                aria-label="HTML 视图切换"
                className="inline-flex h-7 items-center border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-0.5"
              >
                <button
                  type="button"
                  data-testid="file-viewer-html-source-btn"
                  aria-pressed={htmlViewMode === 'source'}
                  onClick={() => setHtmlViewMode('source')}
                  className={`inline-flex h-6 items-center gap-1 px-2 text-xs transition-colors ${
                    htmlViewMode === 'source'
                      ? 'bg-[var(--surface-card)] font-medium text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Code2 className="h-3.5 w-3.5 shrink-0" />
                  <span>源码</span>
                </button>
                <button
                  type="button"
                  data-testid="file-viewer-html-preview-btn"
                  aria-pressed={htmlViewMode === 'preview'}
                  onClick={() => setHtmlViewMode('preview')}
                  className={`inline-flex h-6 items-center gap-1 px-2 text-xs transition-colors ${
                    htmlViewMode === 'preview'
                      ? 'bg-[var(--surface-card)] font-medium text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Eye className="h-3.5 w-3.5 shrink-0" />
                  <span>预览</span>
                </button>
              </div>
              {state.projectId && (
                <button
                  type="button"
                  data-testid="file-viewer-html-browser-btn"
                  title="在浏览器新标签页安全预览"
                  onClick={handleOpenHtmlInBrowser}
                  className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2 text-xs font-medium"
                >
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden sm:inline">在浏览器中预览</span>
                </button>
              )}
            </div>
          )}

          {!isStandalone && !restoringPath && (
            <button
              type="button"
              data-testid="file-viewer-locate-in-tree-btn"
              title="在文件树中定位"
              aria-label="在文件树中定位"
              onClick={handleLocateInTree}
              className="inline-flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <LocateFixed className="h-3.5 w-3.5" />
            </button>
          )}

          {canFindInViewer && !restoringPath && (
            <button
              ref={findTriggerBtnRef}
              type="button"
              data-testid="file-viewer-find-btn"
              aria-label="页内查找"
              aria-pressed={isFindBarVisible}
              title="页内查找 (⌘F / Ctrl+F)"
              onClick={() => {
                if (isFindBarVisible) {
                  closeFindBar('button');
                } else {
                  openFindBar();
                }
              }}
              className={`inline-flex h-7 w-7 items-center justify-center transition-colors ${
                isFindBarVisible
                  ? 'bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] text-primary'
                  : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
            >
              <Search className="h-3.5 w-3.5" />
            </button>
          )}

          {!restoringPath && <StagedQuotesTray active={isActive} />}

          {/* Overflow actions menu (`⋯`) */}
          <div ref={moreMenuRef} hidden={restoringPath} className="relative">
            <button
              type="button"
              data-testid="file-viewer-more-btn"
              aria-label="更多文件操作"
              aria-expanded={moreMenuOpen}
              onClick={() => setMoreMenuOpen((prev) => !prev)}
              className="inline-flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <Ellipsis className="h-4 w-4" />
            </button>

            {moreMenuOpen && (
              <div
                data-testid="file-viewer-more-menu"
                className="friday-gba-menu absolute right-0 top-full z-30 mt-1 min-w-[152px] bg-[var(--surface-card)] p-1 shadow-lg"
              >
                {canOpenInTerminal && syncState?.editor === 'nvim' && syncState.status === 'connected' && (
                  <button
                    type="button"
                    data-testid="file-viewer-open-terminal-btn"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      handleTerminalButtonClick();
                    }}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-[var(--surface-hover)]"
                  >
                    <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>终端定位</span>
                  </button>
                )}
                {!showEditor && !showInlineEditorOnly && !showInlineMarkdownSplit && state.kind === 'markdown' && (
                  <button
                    type="button"
                    data-testid="file-viewer-toggle-raw-md"
                    onClick={() => {
                      setMarkdownSourceView((prev) => !prev);
                      setMoreMenuOpen(false);
                    }}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-[var(--surface-hover)]"
                  >
                    {markdownSourceView ? (
                      <>
                        <FileText className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>返回阅读排版</span>
                      </>
                    ) : (
                      <>
                        <Code2 className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>查看只读源码</span>
                      </>
                    )}
                  </button>
                )}
                {!isStandalone && (
                  <button
                    type="button"
                    data-testid="file-viewer-more-locate-btn"
                    onClick={handleLocateInTree}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-[var(--surface-hover)]"
                  >
                    <LocateFixed className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>在文件树中定位</span>
                  </button>
                )}
                {isHtmlFile && state.projectId && (
                  <button
                    type="button"
                    data-testid="file-viewer-more-html-browser-btn"
                    onClick={handleOpenHtmlInBrowser}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-[var(--surface-hover)]"
                  >
                    <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>在浏览器中预览</span>
                  </button>
                )}
                <button
                  type="button"
                  data-testid="file-viewer-reload-btn"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setManualReloadNonce((prev) => prev + 1);
                  }}
                  className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-[var(--surface-hover)]"
                >
                  <RefreshCw className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>重新读取</span>
                </button>
                <button
                  type="button"
                  data-testid="file-viewer-copy-path-btn"
                  onClick={() => void handleCopyPath()}
                  className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-[var(--surface-hover)]"
                >
                  <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>{copiedPath ? '已复制路径' : '复制路径'}</span>
                </button>
                <button
                  type="button"
                  data-testid="file-viewer-download-btn"
                  onClick={() => void handleDownload()}
                  className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-[var(--surface-hover)]"
                >
                  <Download className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>下载文件</span>
                </button>
                {!isStandalone && (
                  <button
                    type="button"
                    data-testid="file-viewer-standalone-btn"
                    onClick={handleOpenStandaloneTab}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-[var(--surface-hover)]"
                  >
                    <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>在新标签打开</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </header>
      )}

      {blockedPath && (
        <div role="status" data-testid="file-viewer-jump-blocked"
          className="shrink-0 bg-[var(--gba-warm)] px-4 py-1 text-xs text-[var(--gba-gold-text)]">
          Neovim 正在等待输入或暂时忙。请按 Esc 后重新选择文件。
        </div>
      )}

      {externalDiskChanged && isInlineDirty && (
        <div
          role="status"
          data-testid="file-viewer-disk-changed-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--gba-gold-fill)] bg-[var(--gba-warm)] px-4 py-1.5 text-xs text-[var(--gba-gold-text)]"
        >
          <span>磁盘文件已更新 · 已暂停自动重载</span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="file-viewer-reload-from-disk-btn"
              onClick={handleReloadFromDisk}
              className="friday-gba-btn-secondary inline-flex h-6 items-center gap-1 px-2 text-[11.5px] font-medium"
            >
              <RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>从磁盘重载</span>
            </button>
            <button
              type="button"
              data-testid="file-viewer-keep-draft-btn"
              onClick={handleKeepCurrentDraft}
              className="inline-flex h-6 items-center px-2 text-[11.5px] font-medium hover:underline"
            >
              保留当前草稿
            </button>
          </div>
        </div>
      )}

      {/* Keep each PTY mounted across node switches, Markdown, Git and media previews. */}
      <div data-split={split} className={`relative flex min-h-0 min-w-0 flex-1 overflow-hidden ${split === 'columns' ? 'flex-row' : 'flex-col'}`}>
      {isFindBarVisible && (
        <ViewerFindBar
          open={isFindBarVisible}
          query={findQuery}
          caseSensitive={findCaseSensitive}
          matchCount={findMatchCount}
          activeIndex={effectiveFindActiveIndex}
          focusToken={findFocusToken}
          onQueryChange={handleFindQueryChange}
          onToggleCaseSensitive={handleToggleFindCaseSensitive}
          onNext={handleFindNext}
          onPrev={handleFindPrev}
          onClose={closeFindBar}
        />
      )}
      {editor.panes.map((pane) => {
        const visible = showEditor && editor.view?.id === pane.id;
        return (
          <div
            key={pane.id}
            data-testid="file-viewer-neovim"
            data-node-id={pane.nodeId}
            hidden={!visible}
            data-shell-resize={neovimSplit && visible ? 'continuous' : undefined}
            style={neovimSplit && visible ? { flex: '0 0 var(--editor-size, 50%)' } : undefined}
            className="min-h-0 min-w-0 flex-1 overflow-hidden"
          >
            <Suspense fallback={<PixelBusyMatrix />}>
              <EditorShell
                project={pane.project}
                nodeId={pane.nodeId}
                terminalId={pane.id}
                command={pane.command}
                isPlainShell
                isActive={visible && isActive}
                autoFocusOnActivate
                showHeader={false}
                readFallbackSelection={() => editor.readSelection(pane.nodeId, pane.id)}
                onComplete={() => editor.exit(pane.nodeId, pane.id)}
              />
            </Suspense>
          </div>
        );
      })}
      {(showInlineEditorOnly || showInlineMarkdownSplit) && (
        <div
          data-testid="file-viewer-inline-editor-pane"
          style={showInlineMarkdownSplit ? { flex: '0 0 var(--editor-size, 50%)' } : undefined}
          className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
        >
          <InlineCodeEditorBody
            fileName={activeName}
            value={effectiveEditableContent}
            isDirty={isInlineDirty}
            saving={inlineSaving}
            justSaved={inlineJustSaved}
            saveError={inlineSaveError}
            onChange={handleInlineDraftChange}
            onSave={handleInlineSave}
            onDiscard={handleInlineDiscard}
          />
        </div>
      )}
      {showInlineMarkdownSplit && <MarkdownSplitDivider key="inline-columns" columns />}
      {neovimSplit && <MarkdownSplitDivider key={neovimSplit} columns={neovimSplit === 'columns'} />}
      {!showInlineEditorOnly && (split || !(showEditor && editor.view?.id)) && (
      <div
        ref={readerContainerRef}
        onMouseDown={handleReaderMouseDown}
        onMouseUp={handleReaderMouseUp}
        onDoubleClick={handleReaderDoubleClick}
        className={`friday-file-reader relative min-h-0 min-w-0 flex-1 ${
          isHtmlPreview || isCsvTablePreview || (state.kind === 'image' && Boolean(state.mediaUrl) && !state.error)
            ? 'overflow-hidden'
            : 'overflow-auto'
        }`}
        data-testid="file-viewer-reader"
      >
        {canQuoteTextContent && visibleQuoteBar && (
          <QuoteSelectionFloatingBar
            quote={visibleQuoteBar.quote}
            position={visibleQuoteBar.position}
            mode={visibleQuoteBar.mode}
            onSendToChat={handleSendActiveQuoteToChat}
            onStageQuote={handleStageActiveQuote}
            onDismiss={() => dismissQuoteBar(false)}
          />
        )}
        {previewEnabled && !restoringPath && !live && !showLoading && (
          <div role="status" className="sticky top-0 z-10 bg-[var(--gba-warm)] px-4 py-1 text-xs text-[var(--gba-gold-text)]">
            {fallbackNotice}
          </div>
        )}
        {showLoading || (showEditor && !split) ? (
          <div
            role="status"
            data-testid="file-viewer-loading"
            className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground"
          >
            <PixelBusyMatrix className="h-3 w-3" />
            <span>正在读取 {activeName}…</span>
          </div>
        ) : state.error ? (
          <div
            role="alert"
            data-testid="file-viewer-error"
            data-error-kind={state.errorKind ?? undefined}
            data-error-code={state.errorCode ?? undefined}
            className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center"
          >
            <p className="text-sm font-medium text-foreground">{state.error}</p>
            {state.errorDetail && (
              <p className="max-w-lg text-xs leading-relaxed text-muted-foreground">{state.errorDetail}</p>
            )}
            <p className="max-w-lg break-all font-mono text-xs text-muted-foreground">{activePath}</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {state.errorKind === 'image_too_large' && state.projectId && (
                <button
                  type="button"
                  data-testid="file-viewer-error-download-btn"
                  onClick={() => void handleDownload()}
                  className="friday-gba-btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-xs font-medium"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>下载到本地</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setManualReloadNonce((prev) => prev + 1)}
                className="friday-gba-btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-xs font-medium"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>重试读取</span>
              </button>
            </div>
          </div>
        ) : isShowingGitDiff && activeGitGutter && typeof activeGitGutter.headContent === 'string' ? (
          <DiffReadOnlyBody
            key={`${state.loadedNodeId}::${state.loadedPath}::git-diff`}
            filePath={state.loadedPath}
            diffInfo={{
              oldContent: activeGitGutter.headContent,
              newContent: state.content,
            }}
            gitStats={{
              additions: activeGitGutter.additions,
              deletions: activeGitGutter.deletions,
            }}
            fallbackContent={state.content}
            clearLineSelectionNonce={clearLineSelectionNonce}
            onLineSelectionQuote={handleLineSelectionQuote}
            onOpenInTerminal={onOpenInTerminal}
          />
        ) : state.kind === 'diff' && file.diffInfo ? (
          <DiffReadOnlyBody
            key={`${state.loadedNodeId}::${state.loadedPath}`}
            filePath={state.loadedPath}
            diffInfo={file.diffInfo}
            fallbackContent={state.content}
            clearLineSelectionNonce={clearLineSelectionNonce}
            onLineSelectionQuote={handleLineSelectionQuote}
            onOpenInTerminal={onOpenInTerminal}
          />
        ) : state.kind === 'markdown' && !markdownSourceView ? (
          <MarkdownReadOnlyBody
            key={`${state.loadedNodeId}::${state.loadedPath}`}
            filePath={state.loadedPath}
            projectId={state.projectId}
            remoteNodeId={isRemote ? effectiveNodeId : undefined}
            content={markdown}
            showOutline={!split && showOutline}
            activeLine={split ? null : syncedActiveLine}
            followEnabled={!split && followEnabled}
            modified={isModifiedWaiting}
            onOpenInTerminal={onOpenInTerminal}
          />
        ) : isHtmlPreview ? (
          <iframe
            key={`${state.loadedNodeId}::${state.loadedPath}::html-preview`}
            data-testid="file-viewer-html-preview"
            title={`预览 ${activeName}`}
            sandbox="allow-scripts allow-forms allow-downloads"
            srcDoc={state.content}
            referrerPolicy="no-referrer"
            className="block h-full w-full border-0 bg-white"
          />
        ) : isCsvTablePreview ? (
          <CsvReadOnlyBody
            key={`${state.loadedNodeId}::${state.loadedPath}::csv`}
            filePath={state.loadedPath}
            fileName={activeName}
            content={effectiveEditableContent}
            onSwitchToRaw={() => setCsvRawView(true)}
          />
        ) : state.kind === 'markdown' || state.kind === 'code' ? (
          <CodeReadOnlyBody
            key={`${state.loadedNodeId}::${state.loadedPath}`}
            filePath={state.loadedPath}
            fileName={activeName}
            content={isNeovimMode ? state.content : effectiveEditableContent}
            activeLine={syncedActiveLine}
            followEnabled={followEnabled}
            modified={isModifiedWaiting}
            wrapLines={wrapCodeLines}
            gitGutter={activeGitGutter}
            clearLineSelectionNonce={clearLineSelectionNonce}
            onLineSelectionQuote={handleLineSelectionQuote}
            onOpenInTerminal={onOpenInTerminal}
          />
        ) : state.kind === 'image' ? (
          state.mediaUrl ? (
            <div
              data-testid="file-viewer-image-body"
              className="h-full min-h-0 w-full overflow-hidden bg-[var(--surface-chat)]"
            >
              <div
                aria-hidden={imageLightboxOpen || undefined}
                className="h-full min-h-0 w-full"
              >
                <ImagePanZoomBody
                  src={state.mediaUrl}
                  alt={activeName}
                  onOpenLightbox={() => setImageLightboxOpen(true)}
                  onImageError={() => {
                    setState((prev) => {
                      if (prev.mediaUrl) URL.revokeObjectURL(prev.mediaUrl);
                      return {
                        ...prev,
                        mediaUrl: '',
                        error: CORRUPTED_IMAGE_PREVIEW_MESSAGE,
                        errorKind: 'corrupted_media',
                        errorCode: 'MEDIA_DECODE_FAILED',
                        errorDetail: null,
                      };
                    });
                  }}
                />
              </div>
              {imageLightboxOpen && (
                <ImageLightboxModal
                  src={state.mediaUrl}
                  filename={activeName}
                  onClose={() => setImageLightboxOpen(false)}
                />
              )}
            </div>
          ) : (
            <div className="grid h-full place-items-center text-xs text-muted-foreground">
              无法预览图片文件
            </div>
          )
        ) : state.kind === 'pdf' ? (
          state.mediaUrl ? (
            <iframe
              data-testid="file-viewer-pdf-body"
              title={activeName}
              src={state.mediaUrl}
              className="h-full w-full border-0 bg-[var(--surface-chat)]"
            />
          ) : (
            <div className="grid h-full place-items-center text-xs text-muted-foreground">
              无法预览 PDF 文件
            </div>
          )
        ) : state.kind === 'video' ? (
          state.mediaUrl ? (
            <div data-testid="file-viewer-video-body" className="flex h-full w-full items-center justify-center p-6">
              <video className="max-h-full max-w-full" src={state.mediaUrl} controls />
            </div>
          ) : (
            <div className="grid h-full place-items-center text-xs text-muted-foreground">
              无法播放视频文件
            </div>
          )
        ) : state.kind === 'audio' ? (
          state.mediaUrl ? (
            <div data-testid="file-viewer-audio-body" className="grid h-full place-items-center p-6">
              <audio src={state.mediaUrl} controls />
            </div>
          ) : (
            <div className="grid h-full place-items-center text-xs text-muted-foreground">
              无法播放音频文件
            </div>
          )
        ) : (
          <div
            data-testid="file-viewer-binary-body"
            className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center"
          >
            <p className="text-sm font-medium text-foreground">该文件为二进制格式，暂不支持文本预览</p>
            <p className="font-mono text-xs text-muted-foreground">
              {activeName}
              {(() => {
                const ext = activeName.includes('.') ? activeName.split('.').pop()?.toUpperCase() : null;
                const sizeMatch = state.fileRev?.match(/-(\d+)$/);
                const bytes = sizeMatch ? Number(sizeMatch[1]) : null;
                const parts: string[] = [];
                if (ext) parts.push(`${ext} 文件`);
                if (bytes !== null && Number.isFinite(bytes)) {
                  const formatted =
                    bytes < 1024
                      ? `${bytes} B`
                      : bytes < 1024 * 1024
                        ? `${(bytes / 1024).toFixed(1)} KB`
                        : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
                  parts.push(formatted);
                }
                return parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
              })()}
            </p>
            <button
              type="button"
              onClick={() => void handleDownload()}
              className="friday-gba-btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-xs font-medium"
            >
              <Download className="h-3.5 w-3.5" />
              <span>下载到本地</span>
            </button>
          </div>
        )}
      </div>
      )}
      </div>
      {hideHeader && !restoringPath && <StagedQuotesTray active={isActive} floating />}
    </div>
  );
});

export default FileReadOnlyViewer;

import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Copy, Download, Trash2 } from 'lucide-react';

import { useNodeFileTreeWatch } from '@/modules/file-tree';
import { FileReadOnlyViewer } from '@/modules/code-editor/FileReadOnlyViewer';
import type { FileReadOnlyDiffInfo } from '@/modules/code-editor/types';
import {
  clearLegacyEditorDrafts,
  scanLegacyEditorDrafts,
} from '@/modules/code-editor/utils/fileReader';

type DraftFeedbackState =
  | { kind: 'idle'; message: '' }
  | { kind: 'copied'; message: string }
  | { kind: 'exported'; message: string }
  | { kind: 'error'; message: string };

function isAbsoluteFilePath(rawPath: string): boolean {
  return rawPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith('\\\\');
}

function resolveStandaloneFilePath(rawPath: string, rawProjectPath: string): string {
  const trimmedPath = rawPath.trim();
  if (!trimmedPath) return '';
  const trimmedProject = rawProjectPath.trim();
  if (!trimmedProject || isAbsoluteFilePath(trimmedPath)) return trimmedPath;
  const normalizedProject = trimmedProject.replace(/[\\/]+$/, '');
  const normalizedRelative = trimmedPath.replace(/^[\\/]+/, '');
  const separator = normalizedProject.includes('\\') && !normalizedProject.includes('/') ? '\\' : '/';
  return `${normalizedProject}${separator}${normalizedRelative}`;
}

function parseDiffParam(params: URLSearchParams): FileReadOnlyDiffInfo | undefined {
  const rawDiff = params.get('diff');
  if (rawDiff && rawDiff.trim()) {
    try {
      const parsed = JSON.parse(rawDiff) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const old_string = typeof parsed.old_string === 'string' ? parsed.old_string : undefined;
        const new_string = typeof parsed.new_string === 'string' ? parsed.new_string : undefined;
        const oldContent = typeof parsed.oldContent === 'string' ? parsed.oldContent : undefined;
        const newContent = typeof parsed.newContent === 'string' ? parsed.newContent : undefined;
        if (
          old_string !== undefined
          || new_string !== undefined
          || oldContent !== undefined
          || newContent !== undefined
        ) {
          return { old_string, new_string, oldContent, newContent };
        }
      }
    } catch {
      // Ignore malformed JSON and fall back to flat params or normal read-only view.
    }
  }

  const oldContent = params.get('oldContent') ?? params.get('old') ?? undefined;
  const newContent = params.get('newContent') ?? params.get('new') ?? undefined;
  const old_string = params.get('old_string') ?? undefined;
  const new_string = params.get('new_string') ?? undefined;
  if (
    oldContent !== undefined
    || newContent !== undefined
    || old_string !== undefined
    || new_string !== undefined
  ) {
    return { oldContent, newContent, old_string, new_string };
  }
  return undefined;
}

/**
 * Standalone `/editor` route used by the app for desktop files and explicit diffs.
 * Supports both legacy query params (`path`, `projectPath`, `projectId`, `line`) and new query params
 * (`file`, `nodeId`, `line`, `diff`), and offers a safe one-time recovery banner for pre-v3.5.0
 * localStorage drafts (copy verifies clipboard success, export never deletes drafts, clear requires confirmation).
 */
export function StandaloneFileViewer() {
  const [params] = useSearchParams();
  const rawFileParam = params.get('path') || params.get('file') || '';
  const rawProjectPath = params.get('projectPath') || '';
  const filePath = resolveStandaloneFilePath(rawFileParam, rawProjectPath);
  const projectName = (params.get('projectId') || params.get('projectName') || '').trim() || undefined;
  const nodeId = (params.get('nodeId') || '').trim() || undefined;
  const nodeName = (params.get('nodeName') || '').trim() || undefined;
  const rawLine = Number(params.get('line'));
  const targetLine = Number.isInteger(rawLine) && rawLine > 0 ? rawLine : null;

  const diffInfo = useMemo<FileReadOnlyDiffInfo | undefined>(() => parseDiffParam(params), [params]);

  const [legacyDrafts, setLegacyDrafts] = useState(() => scanLegacyEditorDrafts());
  const [draftFeedback, setDraftFeedback] = useState<DraftFeedbackState>({ kind: 'idle', message: '' });
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  // A buffer change inside Neovim updates the breadcrumb without remounting the route.
  const [buffer, setBuffer] = useState<{ query: string; path: string } | null>(null);
  const query = params.toString();
  const displayedPath = buffer?.query === query ? buffer.path : filePath;

  // Standalone routes have no sidebar subscription to deliver external changes.
  const [reloadToken, setReloadToken] = useState(0);
  useNodeFileTreeWatch({
    nodeId,
    files: displayedPath && !diffInfo ? [displayedPath] : [],
    onChange: () => setReloadToken((previous) => previous + 1),
  });

  const handleCopyDrafts = async () => {
    const combined = legacyDrafts
      .map((item) => `/* ${item.storageKey} */\n${item.content}`)
      .join('\n\n---\n\n');
    if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
      setDraftFeedback({
        kind: 'error',
        message: '剪贴板不可用，请点击「导出草稿」下载保存。',
      });
      return;
    }
    try {
      await navigator.clipboard.writeText(combined);
      setDraftFeedback({ kind: 'copied', message: '已复制草稿到剪贴板，确认保存后再清理。' });
    } catch {
      setDraftFeedback({
        kind: 'error',
        message: '复制失败（剪贴板被限制），请改用「导出草稿」下载保存。',
      });
    }
  };

  const handleExportDrafts = () => {
    const combined = legacyDrafts
      .map((item) => `# ${item.storageKey}\n\n${item.content}`)
      .join('\n\n---\n\n');
    const url = URL.createObjectURL(new Blob([combined], { type: 'text/plain;charset=utf-8' }));
    const link = window.document.createElement('a');
    link.href = url;
    link.download = 'friday-legacy-editor-drafts.txt';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setDraftFeedback({
      kind: 'exported',
      message: '已发起草稿下载（本地草稿仍保留，请确认文件完整后再点「清理草稿」）。',
    });
  };

  const handleConfirmClearDrafts = () => {
    clearLegacyEditorDrafts(legacyDrafts.map((item) => item.storageKey));
    setLegacyDrafts([]);
    setConfirmClearOpen(false);
    setDraftFeedback({ kind: 'idle', message: '' });
  };

  if (!filePath) {
    return (
      <div
        role="alert"
        data-testid="standalone-file-viewer-missing"
        className="flex h-screen items-center justify-center bg-[var(--surface-chat)] p-6 text-sm text-muted-foreground"
      >
        缺少文件路径参数（path / file）。
      </div>
    );
  }

  const fileName = displayedPath.replace(/\\/g, '/').split('/').pop() || filePath;

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--surface-chat)]">
      {legacyDrafts.length > 0 && (
        <div
          role="status"
          data-testid="standalone-legacy-draft-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--gba-gold-fill)] bg-[var(--gba-warm)] px-4 py-2 text-xs text-[var(--gba-gold-text)]"
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            <span>
              检测到 {legacyDrafts.length} 份旧版网页编辑器残留草稿，可先复制或导出保存。
            </span>
            {draftFeedback.message && (
              <span
                data-testid="standalone-legacy-draft-feedback"
                data-feedback-kind={draftFeedback.kind}
                className={
                  draftFeedback.kind === 'error'
                    ? 'font-medium text-red-700 dark:text-red-300'
                    : 'text-[11px] opacity-90'
                }
              >
                {draftFeedback.message}
              </span>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="standalone-legacy-draft-copy"
              onClick={() => void handleCopyDrafts()}
              className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11px]"
            >
              <Copy className="h-3 w-3" />
              <span>{draftFeedback.kind === 'copied' ? '已复制' : '复制草稿'}</span>
            </button>
            <button
              type="button"
              data-testid="standalone-legacy-draft-export"
              onClick={handleExportDrafts}
              className="friday-gba-btn-primary inline-flex h-7 items-center gap-1 px-2.5 text-[11px]"
            >
              <Download className="h-3 w-3" />
              <span>导出草稿</span>
            </button>
            {confirmClearOpen ? (
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="standalone-legacy-draft-confirm-clear"
                  onClick={handleConfirmClearDrafts}
                  className="inline-flex h-7 items-center gap-1 bg-red-600 px-2.5 text-[11px] font-medium text-white hover:bg-red-700"
                >
                  <span>确认清理</span>
                </button>
                <button
                  type="button"
                  data-testid="standalone-legacy-draft-cancel-clear"
                  onClick={() => setConfirmClearOpen(false)}
                  className="inline-flex h-7 items-center px-1.5 text-[11px] hover:underline"
                >
                  <span>取消</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="standalone-legacy-draft-dismiss"
                aria-label="清理旧草稿"
                onClick={() => setConfirmClearOpen(true)}
                className="inline-flex h-7 items-center gap-1 px-1.5 text-[11px] hover:underline"
              >
                <Trash2 className="h-3 w-3" />
                <span>清理草稿</span>
              </button>
            )}
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1">
        <FileReadOnlyViewer
          isStandalone
          file={{
            name: fileName,
            path: displayedPath,
            projectName,
            nodeId,
            nodeName,
            diffInfo,
          }}
          nodeId={nodeId}
          nodeName={nodeName}
          primaryEditor
          reloadToken={reloadToken}
          targetLine={buffer?.query === query ? undefined : targetLine ?? undefined}
          onEditorFileChanged={(path) => setBuffer({ query, path })}
          onBack={() => window.close()}
        />
      </div>
    </div>
  );
}

export default StandaloneFileViewer;

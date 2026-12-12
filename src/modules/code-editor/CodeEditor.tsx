import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Code, Download, ExternalLink, FilePlus2, FileText, Maximize2, Minimize2, RefreshCw, Save, X } from 'lucide-react';

import { api } from '@/shared/api';
import { useTheme } from '@/shared/context/ThemeContext';
import { isRemoteNode } from '@/shared/nodeRouting';
import { useCodeEditorSettings } from '@/modules/code-editor/hooks/useCodeEditorSettings';
import { useEditorDocument } from '@/modules/code-editor/hooks/useEditorDocument';
import SourceEditor from '@/modules/code-editor/SourceEditor';
import VditorMarkdown from '@/modules/code-editor/VditorMarkdown';
import { ImageLightboxModal } from '@/shared/ui';
import type { CodeEditorFile } from '@/shared/types';
import '@/modules/code-editor/editor.css';

function countLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

type CodeEditorProps = {
  file: CodeEditorFile;
  onClose?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  projectPath?: string;
  isSidebar?: boolean;
  isExpanded?: boolean;
  onToggleExpand?: (() => void) | null;
  standalone?: boolean;
};

/** Used by workspace dock panels and StandaloneEditor for lightweight file editing, Markdown and media previews. */
export default function CodeEditor({
  file,
  onClose,
  onDirtyChange,
  projectPath,
  isSidebar = true,
  isExpanded = false,
  onToggleExpand,
  standalone = false,
}: CodeEditorProps) {
  const { t } = useTranslation('codeEditor');
  const { isDarkMode } = useTheme();
  const { fontSize, vimMode } = useCodeEditorSettings();
  const capturedFile = useMemo(() => ({ ...file, projectPath: file.projectPath ?? projectPath }), [file, projectPath]);
  const document = useEditorDocument(capturedFile);
  const readMarkdown = useRef<(() => string) | null>(null);
  // Rendered Markdown and source share one working copy; changing modes does not reload the file.
  const [mode, setMode] = useState({ key: '', source: false });
  // Shows a non-blocking inline confirmation bar instead of browser window.confirm when closing with unsaved edits.
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [imageLightboxOpen, setImageLightboxOpen] = useState(false);

  const activeFile = document.file;
  const activeKey = `${activeFile.projectId}:${activeFile.path}`;
  const isMarkdown = /\.(md|markdown)$/i.test(activeFile.name);
  const showSource = !isMarkdown || (mode.key === activeKey ? mode.source : Boolean(file.line && file.path === activeFile.path) || Boolean(activeFile.diffInfo));
  const lineCount = useMemo(() => countLines(document.content), [document.content]);

  useEffect(() => {
    onDirtyChange?.(document.dirty);
  }, [document.dirty, onDirtyChange]);

  const requestClose = useCallback(() => {
    if (!onClose) return;
    const dirty = (readMarkdown.current?.() ?? document.content) !== document.saved;
    if (dirty) {
      setConfirmingClose(true);
      return;
    }
    onClose();
  }, [document.content, document.saved, onClose]);

  const save = useCallback((forceOverwrite = false) => {
    void document.save(readMarkdown.current?.(), { forceOverwrite }).then((ok) => {
      if (ok) setConfirmingClose(false);
    });
  }, [document]);

  const openInNewTab = () => {
    const url = new URL('/editor', window.location.origin);
    url.searchParams.set('path', activeFile.path);
    url.searchParams.set('projectPath', activeFile.projectPath ?? '');
    if (activeFile.projectId) url.searchParams.set('projectId', activeFile.projectId);
    if (activeFile.line) url.searchParams.set('line', String(activeFile.line));
    window.open(url.href, '_blank', 'noopener,noreferrer');
  };

  const download = async () => {
    let url = document.mediaUrl;
    if (!url) {
      if (document.kind === 'text') url = URL.createObjectURL(new Blob([document.content], { type: 'text/plain;charset=utf-8' }));
      else if (activeFile.projectId) {
        const response = isRemoteNode(activeFile.nodeId)
          ? await api.readFileBlob(activeFile.projectId, activeFile.path, {}, activeFile.nodeId)
          : await api.readFileBlob(activeFile.projectId, activeFile.path);
        if (!response.ok) return;
        url = URL.createObjectURL(await response.blob());
      }
    }
    if (!url) return;
    const link = window.document.createElement('a');
    link.href = url;
    link.download = activeFile.name;
    link.click();
    if (!document.mediaUrl) setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const expandLabel = t(isExpanded ? 'actions.exitFullscreen' : 'actions.fullscreen');
  const loading = <div role="status" className="grid h-full place-items-center text-sm text-muted-foreground">{t('loading', { fileName: activeFile.name })}</div>;
  const buttonClass = 'rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40';

  return (
    <div
      className={isSidebar ? 'relative flex h-full w-full flex-col bg-background' : 'fixed inset-0 z-[9999] flex flex-col bg-background'}
      onKeyDownCapture={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          event.stopPropagation();
          save(false);
        }
      }}
    >
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border bg-card/50 px-2 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium text-foreground/90" title={activeFile.path}>
          {activeFile.path}
          {document.dirty ? ' ●' : ''}
        </span>
        {isMarkdown && (
          <button
            type="button"
            className={buttonClass}
            title={t(showSource ? 'actions.markdownDocument' : 'actions.markdownSource')}
            aria-label={t(showSource ? 'actions.markdownDocument' : 'actions.markdownSource')}
            onClick={() => {
              const value = readMarkdown.current?.();
              if (value !== undefined) document.change(value);
              setMode({ key: activeKey, source: !showSource });
            }}
          >
            {showSource ? <FileText size={14} /> : <Code size={14} />}
          </button>
        )}
        {document.kind === 'text' && (
          <button
            type="button"
            className={`${buttonClass} ${document.dirty ? 'text-primary' : ''}`}
            title={t('actions.save')}
            aria-label={t('actions.save')}
            disabled={document.saving || document.loading || !document.dirty}
            onClick={() => save(false)}
          >
            <Save size={14} />
          </button>
        )}
        <button
          type="button"
          className={buttonClass}
          title={t('externalChange.reload', 'Reload from disk')}
          aria-label={t('externalChange.reload', 'Reload from disk')}
          disabled={document.loading}
          onClick={document.reload}
        >
          <RefreshCw size={13} />
        </button>
        <button
          type="button"
          className={buttonClass}
          title={t('actions.download')}
          aria-label={t('actions.download')}
          onClick={() => void download()}
        >
          <Download size={14} />
        </button>
        {!standalone && (
          <button
            type="button"
            className={buttonClass}
            title={t('filePreview.openInNewTab', 'Open in new tab')}
            aria-label={t('filePreview.openInNewTab', 'Open in new tab')}
            onClick={openInNewTab}
          >
            <ExternalLink size={14} />
          </button>
        )}
        {onToggleExpand && (
          <button
            type="button"
            className={buttonClass}
            title={expandLabel}
            aria-label={expandLabel}
            onClick={onToggleExpand}
          >
            {isExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        )}
        {onClose && (
          <button
            type="button"
            className={buttonClass}
            title={t('actions.close')}
            aria-label={t('actions.close')}
            onClick={requestClose}
          >
            <X size={14} />
          </button>
        )}
      </div>

      {confirmingClose && (
        <div role="alert" className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-amber-500/10 px-3 py-1.5 text-xs">
          <span>{t('unsavedChanges.confirmClose', 'You have unsaved changes.')}</span>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" className="rounded bg-primary px-2 py-0.5 text-primary-foreground" onClick={() => { void document.save(readMarkdown.current?.(), { forceOverwrite: true }).then((ok) => { if (ok) onClose?.(); }); }}>
              {t('actions.save', 'Save')}
            </button>
            <button type="button" className="rounded border border-border px-2 py-0.5 text-destructive hover:bg-destructive/10" onClick={() => { setConfirmingClose(false); onClose?.(); }}>
              {t('unsavedChanges.discard', 'Discard')}
            </button>
            <button type="button" className="underline" onClick={() => setConfirmingClose(false)}>
              {t('actions.cancel', 'Cancel')}
            </button>
          </div>
        </div>
      )}

      {document.externalChanged && (
        <div role="status" className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-amber-500/10 px-3 py-1 text-xs">
          <span>{t('externalChange.message', 'The file changed on disk. Your unsaved edits have been kept.')}</span>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" className="underline" onClick={document.reload}>
              {t('externalChange.reload', 'Reload from disk')}
            </button>
            <button type="button" className="underline text-destructive" onClick={() => save(true)}>
              {t('externalChange.overwrite', 'Overwrite disk')}
            </button>
          </div>
        </div>
      )}

      {document.error && !(document.kind === 'text' && document.notFound) && (
        <div role="alert" className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-xs text-destructive">
          <span>{document.error}</span>
          <button type="button" className="shrink-0 underline" onClick={document.reload}>
            {t('externalChange.reload', 'Reload from disk')}
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden">
        {document.loading ? loading : (
          document.kind === 'text' && document.notFound ? (
            <div
              data-testid="code-editor-missing-file-state"
              className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center"
            >
              <FilePlus2 className="h-8 w-8 text-muted-foreground/55" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">
                  文件尚不存在：{activeFile.name}
                </p>
                <p className="max-w-md break-all font-mono text-xs text-muted-foreground">
                  {activeFile.path}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="code-editor-create-missing-file"
                  disabled={document.saving}
                  onClick={() => void document.createMissingFile()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  <FilePlus2 className="h-3.5 w-3.5" />
                  <span>{document.saving ? '正在创建…' : `新建 ${activeFile.name}`}</span>
                </button>
                <button
                  type="button"
                  onClick={document.reload}
                  className="rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  重试读取
                </button>
              </div>
            </div>
          ) : document.kind === 'text' ? (
            showSource ? (
              <SourceEditor
                key={`${activeFile.projectId}:${activeFile.path}`}
                file={{ ...activeFile, line: file.path === activeFile.path ? file.line : activeFile.line }}
                value={document.content}
                onChange={document.change}
                onSave={() => save(false)}
                onClose={requestClose}
              />
            ) : (
              <VditorMarkdown
                key={`${activeFile.projectId}:${activeFile.path}`}
                value={document.content}
                path={activeFile.path}
                projectId={activeFile.projectId!}
                dark={isDarkMode}
                fontSize={fontSize}
                onChange={document.change}
                readValueRef={readMarkdown}
              />
            )
          ) : document.kind === 'image' ? (
            document.mediaUrl ? (
              <div className="flex h-full w-full flex-col items-center justify-center bg-[var(--surface-chat)] p-6">
                <button
                  type="button"
                  onClick={() => setImageLightboxOpen(true)}
                  aria-label={`全屏预览 ${activeFile.name}`}
                  className="group relative max-h-full max-w-full cursor-zoom-in overflow-hidden border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-2 shadow-sm transition-colors hover:border-primary/50"
                  style={{ clipPath: 'var(--gba-cut)' }}
                >
                  <img
                    key={document.mediaUrl}
                    src={document.mediaUrl}
                    alt={activeFile.name}
                    className="max-h-[75vh] max-w-full object-contain"
                  />
                </button>
                {imageLightboxOpen && (
                  <ImageLightboxModal
                    src={document.mediaUrl}
                    filename={activeFile.name}
                    onClose={() => setImageLightboxOpen(false)}
                  />
                )}
              </div>
            ) : (
              <div className="grid h-full place-items-center text-sm text-muted-foreground">
                {document.error || t('filePreview.error', 'Unable to display this file.')}
              </div>
            )
          ) : document.kind === 'video' ? (
            document.mediaUrl ? (
              <video className="h-full w-full" src={document.mediaUrl} controls />
            ) : (
              <div className="grid h-full place-items-center text-sm text-muted-foreground">
                {document.error || t('filePreview.error', 'Unable to display this file.')}
              </div>
            )
          ) : document.kind === 'audio' ? (
            document.mediaUrl ? (
              <div className="grid h-full place-items-center"><audio src={document.mediaUrl} controls /></div>
            ) : (
              <div className="grid h-full place-items-center text-sm text-muted-foreground">
                {document.error || t('filePreview.error', 'Unable to display this file.')}
              </div>
            )
          ) : document.kind === 'pdf' ? (
            document.mediaUrl ? (
              <iframe title={activeFile.name} src={document.mediaUrl} className="h-full w-full border-0" />
            ) : (
              <div className="grid h-full place-items-center text-sm text-muted-foreground">
                {document.error || t('filePreview.error', 'Unable to display this file.')}
              </div>
            )
          ) : (
            <div className="grid h-full place-items-center text-sm text-muted-foreground">
              {t('binaryFile.message', { fileName: activeFile.name })}
            </div>
          )
        )}
      </div>

      {document.kind === 'text' && (
        <div className="flex h-6 shrink-0 items-center justify-between border-t border-border px-2 text-xs text-muted-foreground">
          <span>{lineCount} {t('footer.lines').replace(/[:：]/g, '')} · {document.content.length}</span>
          <span>{showSource && vimMode ? t('footer.vimShortcuts') : t('footer.saveShortcut', 'Ctrl/Cmd+S to save')}</span>
        </div>
      )}
    </div>
  );
}

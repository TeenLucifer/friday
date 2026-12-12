import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { useFileSystemWatch } from '@/shared/hooks/useFileSystemWatch';
import { isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import type { CodeEditorFile } from '@/shared/types';

type WorkbenchFileRenamedDetail = {
  nodeId?: string;
  oldPath?: string;
  newPath?: string;
  newName?: string;
  type?: 'file' | 'directory';
};

const NO_DIRECTORIES: string[] = [];
const normalize = (path: string) => path.replace(/\\/g, '/').toLowerCase();
const keyOf = (file: CodeEditorFile) => `${normalizePeerId(file.nodeId)}:${file.projectId}:${normalize(file.path)}`;

function remapPathForRename(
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

  if (cmpCurrent === cmpOld) {
    return preserveSeparator(normNew);
  }
  if (type === 'directory' && cmpCurrent.startsWith(`${cmpOld}/`)) {
    return preserveSeparator(`${normNew}${normCurrent.slice(normOld.length)}`);
  }
  return null;
}
const kindOf = (name: string) => /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i.test(name) ? 'image' as const
  : /\.(mp4|webm|mov|ogv)$/i.test(name) ? 'video' as const
    : /\.(mp3|wav|ogg|m4a|flac)$/i.test(name) ? 'audio' as const
      : /\.pdf$/i.test(name) ? 'pdf' as const
        : /\.(zip|gz|7z|rar|exe|dll|woff2?|ttf|bin|pt|pth|safetensors|db|sqlite3?|docx?|xlsx?|pptx?)$/i.test(name) ? 'binary' as const : 'text' as const;

/** Used by CodeEditor for captured file ownership, dirty tracking and event-driven disk refreshes. */
export function useEditorDocument(requestedFile: CodeEditorFile) {
  const { t } = useTranslation('codeEditor');
  // Holds the live working copy, disk baseline, loading/saving status and media blob URL for this editor pane.
  const [document, setDocument] = useState({
    file: requestedFile,
    content: '',
    saved: '',
    loading: true,
    saving: false,
    error: '',
    notFound: false,
    externalChanged: false,
    mediaUrl: '',
    kind: kindOf(requestedFile.name),
  });
  const current = useRef(document);
  const generation = useRef(0);
  // Tracks the requestedFile keys already bound to the active document (both pre-rename and post-rename keys)
  // so re-renders with either the old or updated prop never reload disk content over unsaved edits.
  const seenRequestKeys = useRef<Set<string>>(new Set());
  useEffect(() => { current.current = document; }, [document]);

  const load = useCallback(async (file: CodeEditorFile, background = false) => {
    const request = ++generation.current;
    const baseline = current.current.content;
    setDocument((previous) => background
      ? { ...previous, error: '', notFound: false }
      : { file, content: '', saved: '', loading: true, saving: false, error: '', notFound: false, externalChanged: false, mediaUrl: '', kind: kindOf(file.name) });
    try {
      if (!file.projectId) throw new Error(t('filePreview.missingProject', 'Cannot determine the project that owns this file.'));
      let kind = kindOf(file.name);
      let content = '';
      let mediaUrl = '';
      if (kind === 'text') {
        const response = isRemoteNode(file.nodeId)
          ? await api.readFile(file.projectId, file.path, file.nodeId)
          : await api.readFile(file.projectId, file.path);
        if (response.status === 404) {
          const payload = (await response.json().catch(() => ({}))) as { error?: string };
          if (request === generation.current) {
            setDocument((previous) => ({
              ...previous,
              file,
              kind,
              loading: false,
              notFound: true,
              error: payload.error || 'File not found',
            }));
          }
          return;
        }
        const data = await readApiJson<{ content: string }>(response);
        content = data.content;
        if (content.includes('\0')) {
          kind = 'binary';
          content = '';
        }
      } else if (kind !== 'binary') {
        const response = isRemoteNode(file.nodeId)
          ? await api.readFileBlob(file.projectId, file.path, {}, file.nodeId)
          : await api.readFileBlob(file.projectId, file.path);
        if (!response.ok) throw new Error(t('filePreview.error', 'Unable to display this file.'));
        const blob = await response.blob();
        if (request !== generation.current) return;
        mediaUrl = URL.createObjectURL(blob);
      }
      if (request !== generation.current) {
        if (mediaUrl) URL.revokeObjectURL(mediaUrl);
        return;
      }
      // An external read must not replace typing that began while it was in flight.
      if (background && current.current.content !== baseline) {
        if (mediaUrl) URL.revokeObjectURL(mediaUrl);
        setDocument((previous) => ({ ...previous, externalChanged: true }));
        return;
      }
      setDocument((previous) => ({ ...previous, file, kind, content, saved: content, mediaUrl, loading: false, error: '', notFound: false, externalChanged: false }));
    } catch (error) {
      if (request === generation.current) {
        const message = error instanceof Error ? error.message : String(error);
        const isNotFound = /\b(?:not found|enoent|404)\b/i.test(message);
        setDocument((previous) => ({ ...previous, loading: false, error: message, notFound: isNotFound }));
      }
    }
  }, [t]);

  useEffect(() => {
    const key = keyOf(requestedFile);
    if (seenRequestKeys.current.has(key)) return;
    seenRequestKeys.current = new Set([key]);
    void load(requestedFile);
  }, [requestedFile, load]);

  useEffect(() => () => {
    generation.current++;
    seenRequestKeys.current.clear();
  }, []);

  useEffect(() => () => {
    if (document.mediaUrl) URL.revokeObjectURL(document.mediaUrl);
  }, [document.mediaUrl]);

  // Keep open editor file path/name synchronized when renamed from the file tree so Save never resurrects the old path.
  useEffect(() => {
    const handleFileRenamed = (event: Event) => {
      const detail = (event as CustomEvent<WorkbenchFileRenamedDetail | undefined>).detail;
      if (!detail?.oldPath || !detail?.newPath) return;
      const active = current.current;
      if (normalizePeerId(detail.nodeId) !== normalizePeerId(active.file.nodeId)) return;
      const nextPath = remapPathForRename(
        active.file.path,
        detail.oldPath,
        detail.newPath,
        detail.type === 'directory' ? 'directory' : 'file',
      );
      if (!nextPath || nextPath === active.file.path) return;
      const nextName = nextPath.replace(/\\/g, '/').split('/').pop() || active.file.name;
      const nextFile: CodeEditorFile = {
        ...active.file,
        path: nextPath,
        name: nextName,
      };
      seenRequestKeys.current.add(keyOf(active.file));
      seenRequestKeys.current.add(keyOf(nextFile));
      const nextDoc = { ...active, file: nextFile, kind: kindOf(nextName) };
      current.current = nextDoc;
      setDocument((previous) => ({
        ...previous,
        file: nextFile,
        kind: kindOf(nextName),
      }));
    };
    window.addEventListener('workbench:file-renamed', handleFileRenamed);
    return () => window.removeEventListener('workbench:file-renamed', handleFileRenamed);
  }, []);

  const changed = useCallback((paths: string[]) => {
    const active = current.current;
    if (active.loading || active.saving || !paths.some((path) => normalize(path) === normalize(active.file.path))) return;
    if (active.content !== active.saved) setDocument((previous) => ({ ...previous, externalChanged: true }));
    else void load(active.file, true);
  }, [load]);

  const watchedFiles = useMemo(
    () => (isRemoteNode(document.file.nodeId) ? NO_DIRECTORIES : [document.file.path]),
    [document.file.nodeId, document.file.path],
  );
  useFileSystemWatch(NO_DIRECTORIES, changed, watchedFiles);

  const dirty = document.content !== document.saved;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const change = useCallback((content: string) => setDocument((previous) => ({ ...previous, content })), []);

  const save = useCallback(async (contentOverride?: string, options?: { forceOverwrite?: boolean }) => {
    const active = current.current;
    const content = contentOverride ?? active.content;
    if (active.loading || active.saving || active.kind !== 'text' || !active.file.projectId) return false;
    if (content === active.saved && !options?.forceOverwrite) return true;
    if (active.externalChanged && !options?.forceOverwrite) return false;
    const request = generation.current;
    setDocument((previous) => ({ ...previous, content, saving: true, error: '' }));
    try {
      const saveResponse = isRemoteNode(active.file.nodeId)
        ? await api.saveFile(active.file.projectId, active.file.path, content, active.file.nodeId)
        : await api.saveFile(active.file.projectId, active.file.path, content);
      await readApiJson(saveResponse);
      if (request === generation.current) {
        setDocument((previous) => ({ ...previous, saved: content, externalChanged: false }));
      }
      return true;
    } catch (error) {
      if (request === generation.current) {
        setDocument((previous) => ({ ...previous, error: error instanceof Error ? error.message : String(error) }));
      }
      return false;
    } finally {
      if (request === generation.current) {
        setDocument((previous) => ({ ...previous, saving: false }));
      }
    }
  }, []);

  const createMissingFile = useCallback(async (initialContent?: string) => {
    const active = current.current;
    if (active.loading || active.saving || active.kind !== 'text' || !active.file.projectId) return false;
    const isMd = /\.(?:md|markdown)$/i.test(active.file.name);
    const defaultHeading = active.file.name.replace(/\.[^.]+$/, '') || 'Document';
    const content = initialContent ?? (isMd ? `# ${defaultHeading}\n\n` : '');
    const request = generation.current;
    setDocument((previous) => ({ ...previous, saving: true, error: '' }));
    try {
      const saveResponse = isRemoteNode(active.file.nodeId)
        ? await api.saveFile(active.file.projectId, active.file.path, content, active.file.nodeId)
        : await api.saveFile(active.file.projectId, active.file.path, content);
      await readApiJson(saveResponse);
      if (request === generation.current) {
        setDocument((previous) => ({
          ...previous,
          content,
          saved: content,
          notFound: false,
          error: '',
          externalChanged: false,
        }));
      }
      return true;
    } catch (error) {
      if (request === generation.current) {
        setDocument((previous) => ({ ...previous, error: error instanceof Error ? error.message : String(error) }));
      }
      return false;
    } finally {
      if (request === generation.current) {
        setDocument((previous) => ({ ...previous, saving: false }));
      }
    }
  }, []);

  const reload = useCallback(() => {
    const active = current.current;
    void load(active.file, true);
  }, [load]);

  return { ...document, dirty, change, save, createMissingFile, reload };
}

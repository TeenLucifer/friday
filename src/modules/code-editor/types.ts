export type EditorSyncState = {
  editor: 'nvim' | 'vim' | 'none' | null;
  status: 'idle' | 'connecting' | 'connected' | 'disconnected' | 'exited';
  followEnabled: boolean;
  modified: boolean;
  activeLine: number | null;
  activeFilePath: string | null;
  fileRev: string | null;
  hint?: string | null;
};

export type FileReadOnlyDiffInfo = {
  old_string?: string;
  new_string?: string;
  oldContent?: string;
  newContent?: string;
};

export type FileReadOnlyTarget = {
  name: string;
  path: string;
  projectName?: string;
  nodeId?: string;
  nodeName?: string;
  diffInfo?: FileReadOnlyDiffInfo;
};

export type FileViewerMode = 'preview' | 'edit' | 'split' | 'neovim';

export type FileReadOnlyViewerProps = {
  file: FileReadOnlyTarget;
  nodeId?: string;
  nodeName?: string;
  remoteNode?: { id: string; name?: string; baseUrl?: string } | null;
  backLabel?: string | null;
  onBack?: () => void;
  reloadToken?: number;
  onLoaded?: (info: { filePath: string; fileRev: string | null; lineCount: number }) => void;
  syncState?: EditorSyncState;
  /** Desktop Files and standalone routes opt in. Chat previews remain read-only. */
  primaryEditor?: boolean;
  /** Optional initial view mode for primaryEditor ('preview' by default). */
  initialViewMode?: FileViewerMode;
  /** Called when the user changes view mode inside primaryEditor. */
  onViewModeChange?: (info: {
    filePath: string;
    nodeId: string;
    mode: FileViewerMode;
  }) => void;
  /** Optional externally managed unsaved draft content preserved across tab switches. */
  draftContent?: string | null;
  /** Called whenever inline editing updates, saves, or discards a file draft. */
  onDraftChange?: (info: {
    filePath: string;
    nodeId: string;
    draft: string | null;
    isDirty: boolean;
  }) => void;
  /** Called after the inline editor persists the active file to disk. */
  onSaved?: (info: { filePath: string; nodeId: string; content: string }) => void;
  isActive?: boolean;
  targetLine?: number;
  requestId?: number;
  onEditorFileChanged?: (path: string, nodeId: string, line: number) => void;
  onOpenInTerminal?: (target: {
    filePath: string;
    line: number;
    source: 'button' | 'dblclick' | 'line-number';
  }) => void;
  isStandalone?: boolean;
  /** Optional mobile/embedded flag: omit the desktop 44px breadcrumb header when the caller supplies its own topbar. */
  hideHeader?: boolean;
  /** Optional code soft-wrap toggle (used by mobile viewer for narrow viewports). */
  wrapCodeLines?: boolean;
};

export type ReadOnlyFileKind =
  | 'markdown'
  | 'code'
  | 'diff'
  | 'image'
  | 'pdf'
  | 'video'
  | 'audio'
  | 'binary';

export type MarkdownHeadingItem = {
  id: string;
  level: number;
  text: string;
  line: number;
};

export type UnifiedDiffLine = {
  kind: 'context' | 'add' | 'remove';
  oldLine: number | null;
  newLine: number | null;
  text: string;
};

export type LegacyEditorDraft = {
  storageKey: string;
  preview: string;
  content: string;
};

export type GitFileGutterStatus =
  | 'clean'
  | 'modified'
  | 'added'
  | 'untracked'
  | 'deleted'
  | 'renamed';

export type GitFileGutterData = {
  isGitRepo: boolean;
  repoRoot?: string;
  relativePath?: string;
  status?: GitFileGutterStatus;
  addedLines: number[];
  modifiedLines: number[];
  deletedAfterLines: number[];
  additions: number;
  deletions: number;
  headContent?: string;
};

export type EditorKind = 'nvim' | 'vim' | 'none';
export type ActiveEditorKind = 'nvim' | 'vim';
export type EditorBridgeConnectionState = 'connecting' | 'connected' | 'disconnected' | 'exited';

export type EditorCapabilities = {
  nvim: boolean;
  nvimVersion?: string;
  vim: boolean;
  platform: string;
  workbenchRoot: string;
};

export type PrepareEditorSyncInput = {
  syncSessionId: string;
  filePath: string;
  line?: number;
};

export type PrepareEditorSyncResult = {
  available: boolean;
  supportsJumpAck?: boolean;
  supportsLivePreview?: boolean;
  editor: EditorKind;
  command?: string;
  ipcAddress?: string;
  normalizedPath: string;
  hint?: string;
};

export type EditorSyncSessionRecord = {
  syncSessionId: string;
  editor: ActiveEditorKind;
  ipcAddress?: string;
  normalizedPath: string;
  createdAt: number;
};

export type EditorSelectionResult = {
  active: boolean;
  mode: string;
  text: string;
};

export type EditorSyncClientMessage =
  | { type: 'attach'; syncSessionId: string; filePath?: string }
  | { type: 'jump'; filePath: string; line: number; origin?: 'preview'; rev?: string | number }
  | { type: 'refresh'; filePath: string }
  | { type: 'read-selection'; requestId: string }
  | { type: 'preview-subscribe'; subscriptionId: string; filePath: string }
  | { type: 'preview-unsubscribe'; subscriptionId: string }
  | { type: 'detach' };

export type EditorSyncServerMessage =
  | { type: 'status'; state: EditorBridgeConnectionState; editor: ActiveEditorKind }
  | {
      type: 'cursor';
      filePath: string;
      line: number;
      modified: boolean;
      fileRev?: string | null;
      origin?: 'editor' | 'preview';
      seq: number;
    }
  | {
      type: 'modified';
      filePath: string;
      line: number;
      modified: boolean;
      fileRev?: string | null;
      seq: number;
    }
  | {
      type: 'saved';
      filePath: string;
      line: number;
      modified: false;
      fileRev: string | null;
      seq: number;
    }
  | {
      type: 'preview';
      subscriptionId: string;
      filePath: string;
      content: string;
      modified: boolean;
      changedtick: number;
    }
  | {
      type: 'preview-error';
      changedtick?: number;
      subscriptionId: string;
      filePath: string;
      code: 'PREVIEW_TOO_LARGE' | 'PREVIEW_NOT_CURRENT' | 'PREVIEW_INVALID_PATH' | 'PREVIEW_UNAVAILABLE';
      message: string;
    }
  | { type: 'jumped'; rev: number | string; filePath: string; line: number }
  | { type: 'selection-result'; requestId: string; active: boolean; mode: string; text: string }
  | {
      type: 'error';
      code: string;
      message: string;
      rev?: number | string;
      // JUMP_BLOCKED can include the last validated editor position, never the requested path.
      filePath?: string;
      line?: number;
      modified?: boolean;
    };

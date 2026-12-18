import type { CodeEditorDiffInfo } from '@/shared/types';

export const FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT = 'friday:open-file-in-workspace';
export const FRIDAY_OPEN_FILES_WORKSPACE_EVENT = 'friday:open-files-workspace';
export const FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT = 'friday:reveal-directory-in-workspace';
export const FRIDAY_ACTIVE_FILE_CHANGED_EVENT = 'friday:active-file-changed';

export type WorkspaceFileReturnTarget = {
  label: string;
  panel?: 'groupChat' | 'kanban' | 'quota-board' | 'pokedex-board' | 'home';
};

export type OpenWorkspaceFileRequest = {
  /** Monotonic identity assigned when buffered so StrictMode double-init never drops the first request. */
  requestId?: number;
  filePath: string;
  fileName?: string;
  projectId?: string;
  projectPath?: string;
  nodeId?: string;
  line?: number;
  diffInfo?: CodeEditorDiffInfo | null;
  returnTo?: WorkspaceFileReturnTarget | null;
  /** True when triggered from Neovim BufEnter — must NEVER steal terminal focus. */
  fromEditorSync?: boolean;
};

export type ActiveWorkspaceFileSnapshot = {
  filePath: string;
  nodeId: string;
};

export type RevealWorkspaceDirectoryRequest = {
  /** Monotonic identity assigned when buffered so StrictMode double-init never drops the first request. */
  requestId?: number;
  path: string;
  name?: string;
  nodeId?: string;
};

let requestSeq = 0;
let pendingWorkspaceFileRequest: OpenWorkspaceFileRequest | null = null;
let pendingWorkspaceDirectoryRequest: RevealWorkspaceDirectoryRequest | null = null;
let activeWorkspaceFile: ActiveWorkspaceFileSnapshot | null = null;

function stampRequest(request: OpenWorkspaceFileRequest): OpenWorkspaceFileRequest {
  if (typeof request.requestId === 'number' && request.requestId > 0) {
    return request;
  }
  requestSeq += 1;
  return { ...request, requestId: requestSeq };
}

export function bufferPendingWorkspaceFileRequest(request: OpenWorkspaceFileRequest): OpenWorkspaceFileRequest {
  const stamped = stampRequest(request);
  pendingWorkspaceFileRequest = stamped;
  return stamped;
}

export function peekPendingWorkspaceFileRequest(): OpenWorkspaceFileRequest | null {
  return pendingWorkspaceFileRequest;
}

export function consumePendingWorkspaceFileRequest(expectedRequestId?: number): OpenWorkspaceFileRequest | null {
  const current = pendingWorkspaceFileRequest;
  if (!current) return null;
  if (expectedRequestId !== undefined && current.requestId !== expectedRequestId) {
    return null;
  }
  pendingWorkspaceFileRequest = null;
  return current;
}

export function getActiveWorkspaceFile(): ActiveWorkspaceFileSnapshot | null {
  return activeWorkspaceFile;
}

export function publishActiveWorkspaceFile(snapshot: ActiveWorkspaceFileSnapshot | null): void {
  activeWorkspaceFile = snapshot;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<ActiveWorkspaceFileSnapshot | null>(FRIDAY_ACTIVE_FILE_CHANGED_EVENT, {
        detail: snapshot,
      }),
    );
  }
}

export function requestOpenWorkspaceFile(request: OpenWorkspaceFileRequest): void {
  const stamped = stampRequest(request);
  pendingWorkspaceFileRequest = stamped;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<OpenWorkspaceFileRequest>(FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT, {
        detail: stamped,
      }),
    );
  }
}

export function requestOpenFilesWorkspace(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(FRIDAY_OPEN_FILES_WORKSPACE_EVENT));
  }
}

export function peekPendingWorkspaceDirectoryRequest(): RevealWorkspaceDirectoryRequest | null {
  return pendingWorkspaceDirectoryRequest;
}

export function consumePendingWorkspaceDirectoryRequest(
  expectedRequestId?: number,
): RevealWorkspaceDirectoryRequest | null {
  const current = pendingWorkspaceDirectoryRequest;
  if (!current) return null;
  if (expectedRequestId !== undefined && current.requestId !== expectedRequestId) {
    return null;
  }
  pendingWorkspaceDirectoryRequest = null;
  return current;
}

/** Switches to the active Files workspace and reveals/expands the target directory in `SidebarFilesPanel`. */
export function requestRevealWorkspaceDirectory(request: RevealWorkspaceDirectoryRequest): void {
  const cleanPath = request.path.trim();
  if (!cleanPath) return;
  requestSeq += 1;
  const stamped: RevealWorkspaceDirectoryRequest = {
    ...request,
    path: cleanPath,
    requestId:
      typeof request.requestId === 'number' && request.requestId > 0
        ? request.requestId
        : requestSeq,
  };
  pendingWorkspaceDirectoryRequest = stamped;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<RevealWorkspaceDirectoryRequest>(FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT, {
        detail: stamped,
      }),
    );
    window.dispatchEvent(new CustomEvent(FRIDAY_OPEN_FILES_WORKSPACE_EVENT));
  }
}

/** Test-only helper to reset buffered module state cleanly between tests. */
export function __resetFilesWorkspaceNavForTests(): void {
  pendingWorkspaceFileRequest = null;
  pendingWorkspaceDirectoryRequest = null;
  activeWorkspaceFile = null;
}

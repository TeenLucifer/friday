import { requestOpenFilesWorkspace } from '@/shared/filesWorkspaceNav';

export const FRIDAY_REVEAL_FILE_IN_TREE_EVENT = 'friday:reveal-file-in-tree';

export type RevealFileInTreeRequest = {
  requestId: number;
  filePath: string;
  nodeId?: string;
};

let revealFileSeq = 0;
let pendingRevealFileRequest: RevealFileInTreeRequest | null = null;

/**
 * Requests `SidebarFilesPanel` / `SidebarProjectTree` to expand all ancestor folders,
 * highlight the target file row, and scroll it into the visible viewport.
 */
export function requestRevealFileInTree(input: {
  filePath: string;
  nodeId?: string;
  openWorkspace?: boolean;
}): void {
  const cleanPath = input.filePath.trim();
  if (!cleanPath) return;
  revealFileSeq += 1;
  const stamped: RevealFileInTreeRequest = {
    requestId: revealFileSeq,
    filePath: cleanPath,
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
  };
  pendingRevealFileRequest = stamped;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<RevealFileInTreeRequest>(FRIDAY_REVEAL_FILE_IN_TREE_EVENT, {
        detail: stamped,
      }),
    );
    if (input.openWorkspace !== false) {
      requestOpenFilesWorkspace();
    }
  }
}

export function peekPendingRevealFileInTreeRequest(): RevealFileInTreeRequest | null {
  return pendingRevealFileRequest;
}

export function consumePendingRevealFileInTreeRequest(expectedRequestId?: number): RevealFileInTreeRequest | null {
  const current = pendingRevealFileRequest;
  if (!current) return null;
  if (expectedRequestId !== undefined && current.requestId !== expectedRequestId) {
    return null;
  }
  pendingRevealFileRequest = null;
  return current;
}

/** Test-only helper to clear buffered reveal-file state between tests. */
export function __resetRevealFileInTreeForTests(): void {
  pendingRevealFileRequest = null;
}

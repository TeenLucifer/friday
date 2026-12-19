export { WorkspaceFileMenu } from '@/modules/file-tree/WorkspaceFileMenu';
export { useFileTreeUpload } from '@/modules/file-tree/hooks/useFileTreeUpload';
export {
  __resetNodeFileTreeWatchPoolsForTests,
  buildNodeFileTreeWatchWebSocketUrl,
  canonicalFilePathKey,
  preserveLogicalPathAlias,
  stripMacPrivateAlias,
  useNodeFileTreeWatch,
} from '@/modules/file-tree/hooks/useNodeFileTreeWatch';
export {
  __resetRevealFileInTreeForTests,
  consumePendingRevealFileInTreeRequest,
  FRIDAY_REVEAL_FILE_IN_TREE_EVENT,
  peekPendingRevealFileInTreeRequest,
  requestRevealFileInTree,
  type RevealFileInTreeRequest,
} from '@/modules/file-tree/revealFileInTree';
export { default as FileTreeUploadProgress } from '@/modules/file-tree/FileTreeUploadProgress';

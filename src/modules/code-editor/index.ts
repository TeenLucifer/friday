export { FileReadOnlyViewer } from '@/modules/code-editor/FileReadOnlyViewer';
export { StandaloneFileViewer } from '@/modules/code-editor/StandaloneFileViewer';
export {
  clearReadOnlyViewerProjectCache,
  detectReadOnlyFileKind,
} from '@/modules/code-editor/utils/fileReader';
export type {
  EditorSyncState,
  FileReadOnlyDiffInfo,
  FileReadOnlyTarget,
  FileReadOnlyViewerProps,
} from '@/modules/code-editor/types';

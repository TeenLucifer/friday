export { FileReadOnlyViewer } from '@/modules/code-editor/FileReadOnlyViewer';
export { StandaloneFileViewer } from '@/modules/code-editor/StandaloneFileViewer';
export {
  clearReadOnlyViewerProjectCache,
  detectReadOnlyFileKind,
} from '@/modules/code-editor/utils/fileReader';
export {
  dispatchQuoteToChat,
  formatQuoteToChatBlock,
  FRIDAY_QUOTE_TO_CHAT_EVENT,
  type QuoteToChatDetail,
  type StagedQuoteItem,
} from '@/modules/code-editor/utils/quoteToChat';
export type {
  EditorSyncState,
  FileReadOnlyDiffInfo,
  FileReadOnlyTarget,
  FileReadOnlyViewerProps,
} from '@/modules/code-editor/types';

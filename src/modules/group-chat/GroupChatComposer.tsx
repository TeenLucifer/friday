import { useEffect, useRef } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  RefObject,
} from 'react';
import type { JSONContent } from '@tiptap/core';
import { AlertCircle, ArrowUp, CornerUpLeft, Eye, Image as ImageIcon, Lock } from 'lucide-react';

import type { ChannelDisplayInfo } from '@/modules/group-chat/channelDisplay';
import type { ComposerReplyQuote } from '@/modules/group-chat/chatContextMenuHelpers';
import type {
  ChannelComposerDraft,
  PendingChatImage,
} from '@/modules/group-chat/context/GroupChatContext';
import { PixelBusyMatrix } from '@/modules/group-chat/GroupChatAvatar';
import {
  GroupChatMentionMenu,
  type MentionCandidate,
} from '@/modules/group-chat/GroupChatMentionMenu';
import type { SerializedComposerDoc } from '@/modules/group-chat/tiptap/composerDocCodec';
import {
  GroupChatTiptapEditor,
  type GroupChatComposerEditorHandle,
} from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import type { MentionSuggestionControllerState } from '@/modules/group-chat/tiptap/mentionSuggestion';
import type { GroupChannelSummary } from '@/shared/types';
import { PixelCloseIcon } from '@/shared/ui';

export type ComposerBusyActor = {
  key: string;
  taskId: string;
  nodeId: string;
  sessionId: string | null;
  avatarPokemonId?: number | null;
  isOwner: boolean;
  displayName: string;
};

export type ComposerBusyStatus = {
  items: ComposerBusyActor[];
  label: string;
};

export type GroupChatComposerProps = {
  activeChannel: GroupChannelSummary;
  channelDisplay: ChannelDisplayInfo;
  isTransparentAgentDm: boolean;
  /** When true (archived project group, offline owner node, or agent-to-agent oversight), locks the composer in read-only mode. */
  isReadOnly?: boolean;
  /** Distinguishes archived project lock, owning-node offline lock, and boss read-only oversight mode. */
  readOnlyReason?: 'archived' | 'owner_offline' | 'oversight' | null;
  errorBannerMessage: string | null;
  noticeBanner?: { kind: 'info' | 'warning'; message: string } | null;
  onDismissNotice?: () => void;
  activeDraft: ChannelComposerDraft;
  replyQuote?: ComposerReplyQuote | null;
  onClearReplyQuote?: () => void;
  pendingImages: readonly PendingChatImage[];
  isDraggingImages: boolean;
  isSending: boolean;
  canSendMessage: boolean;
  allMentionCandidates: MentionCandidate[];
  mentionMenuOpen: boolean;
  visibleMentionCandidates: MentionCandidate[];
  safeMentionIndex: number;
  editorSyncVersion: number;
  editorRef: RefObject<GroupChatComposerEditorHandle>;
  fileInputRef: RefObject<HTMLInputElement>;
  extractImageFiles: (transfer: DataTransfer | null | undefined) => File[];
  onDocChange: (doc: JSONContent, serialized: SerializedComposerDoc) => void;
  onSuggestionStateChange: (state: MentionSuggestionControllerState) => void;
  onHighlightMention: (index: number) => void;
  onSelectMention: (candidate: MentionCandidate) => void;
  onPasteImages: (files: File[]) => void;
  onDropImages: (files: File[]) => void;
  onComposerDragOver: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDragLeave: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDrop: (event: ReactDragEvent<HTMLDivElement>) => void;
  onFileInputChange: (event: ReactChangeEvent<HTMLInputElement>) => void;
  onPreviewPendingImage: (src: string, filename: string) => void;
  onRemovePendingImage: (id: string) => void;
  onSend: () => void;
};

/** Slim modern IM bottom composer: left borderless image icon, expanding Tiptap inline-mention editor, and circular `↑` send button. */
export function GroupChatComposer({
  activeChannel,
  channelDisplay,
  isTransparentAgentDm,
  isReadOnly = false,
  readOnlyReason = null,
  errorBannerMessage,
  noticeBanner = null,
  onDismissNotice,
  activeDraft,
  replyQuote = null,
  onClearReplyQuote,
  pendingImages,
  isDraggingImages,
  isSending,
  canSendMessage,
  allMentionCandidates,
  mentionMenuOpen,
  visibleMentionCandidates,
  safeMentionIndex,
  editorSyncVersion,
  editorRef,
  fileInputRef,
  extractImageFiles,
  onDocChange,
  onSuggestionStateChange,
  onHighlightMention,
  onSelectMention,
  onPasteImages,
  onDropImages,
  onComposerDragOver,
  onComposerDragLeave,
  onComposerDrop,
  onFileInputChange,
  onPreviewPendingImage,
  onRemovePendingImage,
  onSend,
}: GroupChatComposerProps) {
  const effectiveReadOnlyReason = isReadOnly
    ? (readOnlyReason ?? (isTransparentAgentDm ? 'oversight' : 'archived'))
    : (isTransparentAgentDm ? 'oversight' : null);
  const isOversightReadOnly = effectiveReadOnlyReason === 'oversight' || isTransparentAgentDm;
  const isOwnerOfflineReadOnly = effectiveReadOnlyReason === 'owner_offline';
  const editorPlaceholder = isOwnerOfflineReadOnly
    ? '所属节点当前离线，仅支持只读查看'
    : isReadOnly
      ? '该项目已结项归档，仅支持只读查看'
      : isDraggingImages
        ? '松开即可上传图片…'
        : '发消息…';

  const composerCardRef = useRef<HTMLDivElement | null>(null);
  const extractImageFilesRef = useRef(extractImageFiles);
  const onPasteImagesRef = useRef(onPasteImages);

  useEffect(() => {
    extractImageFilesRef.current = extractImageFiles;
    onPasteImagesRef.current = onPasteImages;
  }, [extractImageFiles, onPasteImages]);

  const handleComposerPaste = (event: ReactClipboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent?.defaultPrevented || isReadOnly) {
      return;
    }
    const files = extractImageFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    onPasteImages(files);
  };

  // Fallback for Cmd+V image screenshots right after switching channels (when focus sits on
  // the sidebar button or document body rather than inside the Tiptap editor).
  useEffect(() => {
    if (isReadOnly || typeof window === 'undefined') return;
    const handleWindowPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target && composerCardRef.current?.contains(target)) {
        return;
      }
      if (
        target
        && (target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.isContentEditable
          || Boolean(target.closest('.xterm, .cm-editor, [contenteditable="true"]')))
      ) {
        return;
      }
      const files = extractImageFilesRef.current(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      onPasteImagesRef.current(files);
    };
    window.addEventListener('paste', handleWindowPaste);
    return () => {
      window.removeEventListener('paste', handleWindowPaste);
    };
  }, [isReadOnly]);

  if (isOversightReadOnly) {
    return (
      <footer
        data-testid="group-chat-oversight-readonly-footer"
        className="shrink-0 bg-[var(--surface-chat)] px-5 pb-4 pt-2"
      >
        <div
          data-testid="group-chat-oversight-readonly-banner"
          role="status"
          className="flex items-center justify-center gap-2 rounded-2xl bg-[var(--surface-bubble)] px-4 py-2.5 text-xs text-muted-foreground"
        >
          <Eye className="h-3.5 w-3.5 shrink-0 text-primary/80" />
          <span className="truncate">
            正在旁观 <strong className="font-medium text-foreground">{channelDisplay.title}</strong> 的协作单聊 · 只读模式，不影响双方未读状态
          </span>
        </div>
      </footer>
    );
  }

  return (
    <>
      {errorBannerMessage && (
        <div className="bg-destructive/10 px-5 py-1.5 text-xs text-destructive">
          {errorBannerMessage}
        </div>
      )}

      {noticeBanner && !errorBannerMessage && (
        <div
          data-testid="group-chat-send-notice-banner"
          role="status"
          className={`flex items-center justify-between gap-2 px-5 py-1.5 text-xs ${
            noticeBanner.kind === 'warning'
              ? 'bg-amber-500/10 text-amber-800 dark:text-amber-200'
              : 'bg-sky-500/10 text-sky-800 dark:text-sky-200'
          }`}
        >
          <span className="min-w-0 truncate">{noticeBanner.message}</span>
          {onDismissNotice && (
            <button
              type="button"
              aria-label="关闭提示"
              onClick={onDismissNotice}
              className="shrink-0 rounded p-0.5 opacity-70 transition-opacity hover:opacity-100"
            >
              <PixelCloseIcon className="h-3 w-3" />
            </button>
          )}
        </div>
      )}

      <footer className="shrink-0 bg-[var(--surface-chat)] px-5 pb-4 pt-2">
        <div className="relative min-w-0">
          {!isReadOnly && mentionMenuOpen && (
            <GroupChatMentionMenu
              candidates={visibleMentionCandidates}
              highlightedIndex={safeMentionIndex}
              hasPerchedNameplate={false}
              onHighlight={onHighlightMention}
              onSelect={onSelectMention}
            />
          )}

          <div
            ref={composerCardRef}
            data-testid="group-chat-composer-card"
            data-readonly={isReadOnly ? 'true' : 'false'}
            onPaste={handleComposerPaste}
            onDragOver={onComposerDragOver}
            onDragLeave={onComposerDragLeave}
            onDrop={onComposerDrop}
            className={`relative rounded-[22px] transition-all ${
              isReadOnly
                ? 'bg-black/[0.03] ring-1 ring-black/[0.05] dark:bg-white/[0.03] dark:ring-white/[0.05]'
                : isDraggingImages
                  ? 'bg-[var(--surface-bubble)] ring-2 ring-[#2563EB]/60'
                  : 'bg-[var(--surface-bubble)] ring-1 ring-black/[0.06] focus-within:ring-black/[0.12] dark:ring-white/[0.07] dark:focus-within:ring-white/[0.15]'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              multiple
              disabled={isReadOnly}
              aria-label="选择聊天图片"
              data-testid="group-chat-image-input"
              onChange={onFileInputChange}
              className="hidden"
            />

            {isReadOnly && (
              <div
                data-testid={
                  isOwnerOfflineReadOnly
                    ? 'group-chat-offline-readonly-banner'
                    : 'group-chat-archived-readonly-banner'
                }
                role="status"
                className="mx-3 mt-2.5 flex items-center gap-1.5 rounded-xl bg-black/[0.04] px-3 py-1.5 text-xs text-muted-foreground dark:bg-white/[0.05]"
              >
                <Lock className="h-3.5 w-3.5 shrink-0 text-muted-foreground/85" />
                <span>
                  {isOwnerOfflineReadOnly
                    ? '所属节点当前离线（离线只读），仅支持查看历史记录，无法发送新消息。'
                    : '该项目已结项归档，仅支持查看历史记录，无法发送新消息。'}
                </span>
              </div>
            )}

            {replyQuote && (
              <div
                data-testid="composer-reply-quote-bar"
                className="mx-3 mt-2.5 flex items-center justify-between gap-2 rounded-xl border-l-2 border-l-[#2563EB] bg-black/[0.04] px-3 py-1.5 text-xs dark:bg-white/[0.05]"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <CornerUpLeft className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
                  <span
                    data-testid="composer-reply-quote-sender"
                    className="shrink-0 font-semibold text-foreground"
                  >
                    {replyQuote.senderName}
                  </span>
                  <span className="shrink-0 text-muted-foreground/70">:</span>
                  <span
                    data-testid="composer-reply-quote-excerpt"
                    className="min-w-0 flex-1 truncate text-muted-foreground"
                    title={replyQuote.excerpt}
                  >
                    {replyQuote.excerpt}
                  </span>
                </div>
                {onClearReplyQuote && (
                  <button
                    type="button"
                    data-testid="composer-reply-quote-clear"
                    aria-label="取消引用回复"
                    title="取消引用"
                    onClick={onClearReplyQuote}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-black/[0.07] hover:text-foreground dark:hover:bg-white/[0.10]"
                  >
                    <PixelCloseIcon className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}

            {pendingImages.length > 0 && (
              <div
                data-testid="group-chat-pending-images"
                className="flex flex-wrap gap-2 px-3.5 pt-3"
              >
                {pendingImages.map((image) => (
                  <div
                    key={image.id}
                    data-testid="group-chat-pending-image-item"
                    data-upload-status={image.status}
                    className="group relative h-14 w-14 overflow-hidden rounded-xl bg-black/[0.06] dark:bg-white/[0.06]"
                  >
                    {image.previewUrl ? (
                      <button
                        type="button"
                        aria-label={`预览待发送图片 ${image.name}`}
                        title="点击查看大图"
                        onClick={() => onPreviewPendingImage(image.previewUrl, image.name)}
                        className="block h-full w-full cursor-zoom-in"
                      >
                        <img
                          src={image.previewUrl}
                          alt={image.name}
                          className={`h-full w-full object-cover ${
                            image.status === 'uploading' ? 'opacity-60' : ''
                          }`}
                        />
                      </button>
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-[10px] text-muted-foreground">
                        图片
                      </div>
                    )}

                    {image.status === 'uploading' && (
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/45">
                        <PixelBusyMatrix className="h-3.5 w-3.5" />
                      </div>
                    )}

                    {image.status === 'error' && (
                      <div
                        title={image.errorMessage || '上传失败'}
                        className="pointer-events-none absolute inset-0 flex items-center justify-center bg-destructive/30 text-destructive-foreground"
                      >
                        <AlertCircle className="h-4 w-4" />
                      </div>
                    )}

                    <button
                      type="button"
                      aria-label={`移除图片 ${image.name}`}
                      title="移除图片"
                      onClick={(event) => {
                        event.stopPropagation();
                        onRemovePendingImage(image.id);
                      }}
                      className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-black/65 text-white transition-colors hover:bg-black/85"
                    >
                      <PixelCloseIcon className="h-2.5 w-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-end gap-2 px-2.5 py-1.5">
              <button
                type="button"
                disabled={isReadOnly}
                aria-label="上传图片"
                title={
                  isOwnerOfflineReadOnly
                    ? '所属节点当前离线，暂不支持发送图片'
                    : isReadOnly
                      ? '已归档项目群为只读'
                      : '上传图片（也支持 Cmd+V 粘贴截图或拖放）'
                }
                onClick={() => {
                  if (!isReadOnly) fileInputRef.current?.click();
                }}
                className="mb-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-black/[0.06] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent dark:hover:bg-white/[0.08]"
              >
                <ImageIcon className="h-[18px] w-[18px]" strokeWidth={1.75} />
              </button>

              <div className="min-w-0 flex-1 [&_.friday-tiptap-editor]:max-h-[160px] [&_.friday-tiptap-editor]:min-h-[34px] [&_.friday-tiptap-editor]:px-1 [&_.friday-tiptap-editor]:py-1.5 [&_.friday-tiptap-editor]:text-[14px] [&_.friday-tiptap-editor]:leading-[1.45]">
                <GroupChatTiptapEditor
                  ref={editorRef}
                  channelId={activeChannel.id}
                  draft={activeDraft}
                  syncVersion={editorSyncVersion}
                  placeholder={editorPlaceholder}
                  disabled={isReadOnly}
                  mentionCandidates={allMentionCandidates}
                  extractImageFiles={extractImageFiles}
                  onDocChange={onDocChange}
                  onSuggestionStateChange={onSuggestionStateChange}
                  onPasteImages={onPasteImages}
                  onDropImages={onDropImages}
                  onSend={onSend}
                />
              </div>

              <button
                type="button"
                disabled={isReadOnly || !canSendMessage}
                onClick={onSend}
                aria-label="发送消息"
                title="发送消息 (Enter)"
                className={`mb-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all disabled:cursor-not-allowed ${
                  !isReadOnly && canSendMessage
                    ? 'bg-[#2563EB] text-white shadow-sm hover:bg-[#1D4ED8]'
                    : 'bg-black/[0.07] text-muted-foreground/45 dark:bg-white/[0.07]'
                }`}
              >
                {isSending ? (
                  <PixelBusyMatrix className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ArrowUp className="h-[17px] w-[17px]" strokeWidth={2.25} />
                )}
              </button>
            </div>
          </div>
        </div>
      </footer>
    </>
  );
}

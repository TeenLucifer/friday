import { useEffect, useRef } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  RefObject,
} from 'react';
import type { JSONContent } from '@tiptap/core';
import { AlertCircle, ArrowUp, CornerUpLeft, Eye, Image as ImageIcon, Lock } from 'lucide-react';

import {
  lookupAuthoritativeAvatarPokemonId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  resolveChannelDisplay,
  resolveParticipantStatus,
  resolveProjectChannelBadgeSeed,
  type ChannelDisplayInfo,
} from '@/modules/group-chat/channelDisplay';
import type { ComposerReplyQuote } from '@/modules/group-chat/chatContextMenuHelpers';
import type {
  ChannelComposerDraft,
  PendingChatImage,
} from '@/modules/group-chat/context/GroupChatContext';
import {
  parseProjectAvatar,
  PixelBusyMatrix,
  PokemonAvatar,
  ProjectAvatar,
  readChannelAvatar,
  resolveParticipantAvatarPokemonId,
} from '@/modules/group-chat/GroupChatAvatar';
import {
  GroupChatMentionMenu,
  type MentionCandidate,
} from '@/modules/group-chat/GroupChatMentionMenu';
import { getPokemonAvatarForTask } from '@/modules/group-chat/pokemonAvatars';
import type { SerializedComposerDoc } from '@/modules/group-chat/tiptap/composerDocCodec';
import {
  GroupChatTiptapEditor,
  type GroupChatComposerEditorHandle,
} from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import type { MentionSuggestionControllerState } from '@/modules/group-chat/tiptap/mentionSuggestion';
import type { GroupChannelSummary, GroupMemberRecord } from '@/shared/types';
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

export type GroupChatComposerNameplateProps = {
  channel: GroupChannelSummary;
  members?: readonly GroupMemberRecord[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  busyChannelByMember?: ReadonlyMap<string, string>;
  busyStatus?: ComposerBusyStatus | null;
};

const NAMEPLATE_BORDER_CUTOUT_STYLE = {
  background:
    'linear-gradient(to bottom, var(--surface-chat) 0%, var(--surface-chat) 71%, var(--surface-bubble) 71%, var(--surface-bubble) 100%)',
};

/**
 * Pixel Pokémon dialogue-frame nameplate perched on the top-left border of the chat composer,
 * unifying target identity and live busy/processing status into a single crisp row:
 * - Single DM (User ↔ Agent): perched 28px pixel sprite + pixel zh-Hans name + Pokédex #ID (+ inline busy status & PixelBusyMatrix when active).
 * - Dual DM (Agent ↔ Agent / Oversight DM): twin perched 28px pixel sprites + `A ↔ B` (+ inline busy status & PixelBusyMatrix when active).
 * - Main / Project Group: pops out when members are actively processing with group avatar + busy actor sprites + PixelBusyMatrix + status label.
 */
export function GroupChatComposerNameplate({
  channel,
  members,
  agentAvatarIndex,
  busyChannelByMember,
  busyStatus = null,
}: GroupChatComposerNameplateProps) {
  const display = resolveChannelDisplay(channel, agentAvatarIndex);
  const statusOptions = busyChannelByMember
    ? { channelId: channel.id, busyChannelByMember }
    : undefined;

  if (display.avatarMode === 'group') {
    // Keep idle group composers decluttered (channel title is already shown in the top header);
    // surface the perched nameplate only when members are actively processing.
    if (!busyStatus) {
      return null;
    }
    const isMainGroup = channel.id === 'group';
    const channelAvatar = isMainGroup
      ? (readChannelAvatar(channel as GroupChannelSummary & { avatar?: string | null }) || 'ball:master')
      : readChannelAvatar(channel as GroupChannelSummary & { avatar?: string | null });
    const badgeSeed = resolveProjectChannelBadgeSeed(channel);
    const parsedAvatar = parseProjectAvatar(channelAvatar, badgeSeed);
    const isPokemonAvatar = parsedAvatar.kind === 'pokemon';
    const nameplateTitle = display.title.trim() || channel.title || '工作群';

    return (
      <div
        data-testid="chat-composer-nameplate"
        data-nameplate-mode="group"
        style={NAMEPLATE_BORDER_CUTOUT_STYLE}
        className={`pointer-events-none absolute ${isPokemonAvatar ? '-top-[20px]' : '-top-[18px]'} left-3 z-10 inline-flex max-w-[calc(100%-24px)] select-none items-end gap-2 px-2 leading-none`}
      >
        <ProjectAvatar
          avatar={channelAvatar}
          seed={badgeSeed}
          label={nameplateTitle}
          size={isPokemonAvatar ? 'md' : 'sm'}
          boxClassName={isPokemonAvatar ? 'h-7 w-7' : 'h-6 w-6'}
        />
        <div className="flex min-w-0 items-center gap-1.5 pb-[4px]">
          <span
            data-testid="group-chat-typing-indicator"
            role="status"
            aria-live="polite"
            className="inline-flex min-w-0 items-center gap-1.5 text-[11px] leading-none text-emerald-600 dark:text-emerald-400"
          >
            <span aria-hidden="true" className="inline-flex shrink-0 -space-x-1">
              {busyStatus.items.slice(0, 3).map((item) => (
                <PokemonAvatar
                  key={item.key}
                  taskId={item.taskId}
                  nodeId={item.nodeId}
                  sessionId={item.sessionId}
                  avatarPokemonId={
                    lookupAuthoritativeAvatarPokemonId(
                      { nodeId: item.nodeId, taskId: item.taskId, sessionId: item.sessionId },
                      agentAvatarIndex,
                    ) ?? item.avatarPokemonId
                  }
                  label={item.displayName}
                  size="xs"
                  boxClassName="h-4 w-4"
                />
              ))}
            </span>
            <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">{busyStatus.label}</span>
          </span>
        </div>
      </div>
    );
  }

  if (display.avatarMode === 'dual' && display.primaryAgent && display.secondaryAgent) {
    const first = display.primaryAgent;
    const second = display.secondaryAgent;
    const firstSpec = getPokemonAvatarForTask(
      first.taskId,
      first.nodeId,
      first.label,
      first.sessionId,
      resolveParticipantAvatarPokemonId(first, members, agentAvatarIndex),
    );
    const secondSpec = getPokemonAvatarForTask(
      second.taskId,
      second.nodeId,
      second.label,
      second.sessionId,
      resolveParticipantAvatarPokemonId(second, members, agentAvatarIndex),
    );
    const firstStatus = resolveParticipantStatus(first, members, statusOptions);
    const secondStatus = resolveParticipantStatus(second, members, statusOptions);
    const isAnyBusy = firstStatus === 'busy' || secondStatus === 'busy' || Boolean(busyStatus);

    return (
      <div
        data-testid="chat-composer-nameplate"
        data-nameplate-mode="dual"
        style={NAMEPLATE_BORDER_CUTOUT_STYLE}
        className="pointer-events-none absolute -top-[20px] left-3 z-10 inline-flex max-w-[calc(100%-24px)] select-none items-end gap-2 px-2 leading-none"
      >
        <span aria-hidden="true" className="inline-flex shrink-0 items-end -space-x-1">
          <img
            src={firstSpec.src}
            alt={firstSpec.name}
            data-testid="chat-composer-nameplate-sprite"
            data-pokemon-id={firstSpec.id}
            data-perch-busy={firstStatus === 'busy' ? 'true' : 'false'}
            style={{ imageRendering: 'pixelated' }}
            className={`h-7 w-7 shrink-0 object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.32)] [image-rendering:pixelated] ${
              firstStatus === 'busy'
                ? 'friday-pixel-perch-busy'
                : firstStatus === 'offline'
                  ? 'opacity-60 grayscale'
                  : ''
            }`}
          />
          <img
            src={secondSpec.src}
            alt={secondSpec.name}
            data-testid="chat-composer-nameplate-sprite"
            data-pokemon-id={secondSpec.id}
            data-perch-busy={secondStatus === 'busy' ? 'true' : 'false'}
            style={{ imageRendering: 'pixelated' }}
            className={`h-7 w-7 shrink-0 object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.32)] [image-rendering:pixelated] ${
              secondStatus === 'busy'
                ? 'friday-pixel-perch-busy'
                : secondStatus === 'offline'
                  ? 'opacity-60 grayscale'
                  : ''
            }`}
          />
        </span>
        <div className="flex min-w-0 items-center gap-1.5 pb-[4px]">
          <span className="font-pixel-zh shrink-0 text-[14px] leading-none text-foreground/90">
            {firstSpec.name}
          </span>
          <span className="font-pixel shrink-0 text-[11px] leading-none text-muted-foreground/55">
            ↔
          </span>
          <span className="font-pixel-zh shrink-0 text-[14px] leading-none text-foreground/90">
            {secondSpec.name}
          </span>
          {isAnyBusy && (
            <span
              data-testid="group-chat-typing-indicator"
              role="status"
              aria-live="polite"
              className="inline-flex min-w-0 items-center gap-1.5 pl-1 text-[11px] leading-none text-emerald-600 dark:text-emerald-400"
            >
              <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{busyStatus?.label || '正在处理中…'}</span>
            </span>
          )}
        </div>
      </div>
    );
  }

  if (display.primaryAgent) {
    const target = display.primaryAgent;
    const spec = getPokemonAvatarForTask(
      target.taskId,
      target.nodeId,
      target.label,
      target.sessionId,
      resolveParticipantAvatarPokemonId(target, members, agentAvatarIndex),
    );
    const status = resolveParticipantStatus(target, members, statusOptions);
    const isBusy = status === 'busy' || Boolean(busyStatus);
    const dexLabel = `#${String(spec.id).padStart(4, '0')}`;

    return (
      <div
        data-testid="chat-composer-nameplate"
        data-nameplate-mode="single"
        style={NAMEPLATE_BORDER_CUTOUT_STYLE}
        className="pointer-events-none absolute -top-[20px] left-3 z-10 inline-flex max-w-[calc(100%-24px)] select-none items-end gap-2 px-2 leading-none"
      >
        <img
          src={spec.src}
          alt={spec.name}
          aria-hidden="true"
          data-testid="chat-composer-nameplate-sprite"
          data-pokemon-id={spec.id}
          data-perch-busy={isBusy ? 'true' : 'false'}
          style={{ imageRendering: 'pixelated' }}
          className={`h-7 w-7 shrink-0 object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.32)] [image-rendering:pixelated] ${
            isBusy
              ? 'friday-pixel-perch-busy'
              : status === 'offline'
                ? 'opacity-60 grayscale'
                : ''
          }`}
        />
        <div className="flex min-w-0 items-center gap-1.5 pb-[4px]">
          <span className="font-pixel-zh shrink-0 text-[14px] leading-none text-foreground/90">
            {spec.name}
          </span>
          <span className="font-pixel shrink-0 text-[11px] leading-none text-muted-foreground/55">
            {dexLabel}
          </span>
          {isBusy && (
            <span
              data-testid="group-chat-typing-indicator"
              role="status"
              aria-live="polite"
              className="inline-flex min-w-0 items-center gap-1.5 pl-1 text-[11px] leading-none text-emerald-600 dark:text-emerald-400"
            >
              <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{busyStatus?.label || '对方正在处理中…'}</span>
            </span>
          )}
        </div>
      </div>
    );
  }

  return null;
}

export type GroupChatComposerProps = {
  activeChannel: GroupChannelSummary;
  channelDisplay: ChannelDisplayInfo;
  members?: readonly GroupMemberRecord[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  busyChannelByMember?: ReadonlyMap<string, string>;
  busyStatus?: ComposerBusyStatus | null;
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

/** Spacious two-row desktop IM composer card (~98px default height) with perched pixel Pokémon nameplate & PixelBusyMatrix status. */
export function GroupChatComposer({
  activeChannel,
  channelDisplay,
  members = [],
  agentAvatarIndex = null,
  busyChannelByMember,
  busyStatus = null,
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

  const hasPerchedNameplate =
    channelDisplay.avatarMode !== 'group' || Boolean(!isReadOnly && busyStatus);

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
        className="shrink-0 overflow-visible bg-[var(--surface-chat)] px-5 pb-4 pt-6"
      >
        <div className="relative min-w-0">
          <div
            data-testid="group-chat-oversight-readonly-banner"
            role="status"
            className="relative flex items-center justify-center gap-2 rounded-xl border border-black/[0.08] bg-[var(--surface-bubble)] px-4 py-3 text-xs text-muted-foreground dark:border-white/[0.09]"
          >
            <GroupChatComposerNameplate
              channel={activeChannel}
              members={members}
              agentAvatarIndex={agentAvatarIndex}
              busyChannelByMember={busyChannelByMember}
              busyStatus={busyStatus}
            />
            <Eye className="h-3.5 w-3.5 shrink-0 text-primary/80" />
            <span className="truncate">
              正在旁观 <strong className="font-medium text-foreground">{channelDisplay.title}</strong> 的协作单聊 · 只读模式，不影响双方未读状态
            </span>
          </div>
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

      <footer
        className={`shrink-0 overflow-visible bg-[var(--surface-chat)] px-5 pb-4 ${
          hasPerchedNameplate ? 'pt-6' : 'pt-2.5'
        }`}
      >
        <div className="relative min-w-0">
          {!isReadOnly && mentionMenuOpen && (
            <GroupChatMentionMenu
              candidates={visibleMentionCandidates}
              highlightedIndex={safeMentionIndex}
              hasPerchedNameplate={hasPerchedNameplate}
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
            className={`relative rounded-xl border transition-all ${
              isReadOnly
                ? 'border-black/[0.06] bg-[var(--surface-bubble)] dark:border-white/[0.07]'
                : isDraggingImages
                  ? 'border-primary/70 bg-[var(--surface-bubble)] ring-2 ring-primary/25'
                  : 'border-black/[0.08] bg-[var(--surface-bubble)] focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/15 dark:border-white/[0.09] dark:focus-within:border-primary/55'
            }`}
          >
            <GroupChatComposerNameplate
              channel={activeChannel}
              members={members}
              agentAvatarIndex={agentAvatarIndex}
              busyChannelByMember={busyChannelByMember}
              busyStatus={isReadOnly ? null : busyStatus}
            />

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
                className="mx-3 mt-3.5 flex items-center gap-1.5 rounded-lg bg-black/[0.04] px-3 py-1.5 text-xs text-muted-foreground dark:bg-white/[0.05]"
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
                className="mx-3 mt-3.5 flex items-center justify-between gap-2 rounded-lg border-l-2 border-l-primary bg-black/[0.04] px-3 py-1.5 text-xs dark:bg-white/[0.05]"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <CornerUpLeft className="h-3.5 w-3.5 shrink-0 text-primary" />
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
                className="flex flex-wrap gap-2 px-3.5 pt-3.5"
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

            <div className="min-w-0 [&_.friday-tiptap-editor]:max-h-[200px] [&_.friday-tiptap-editor]:min-h-[56px] [&_.friday-tiptap-editor]:px-3.5 [&_.friday-tiptap-editor]:pb-1.5 [&_.friday-tiptap-editor]:pt-3 [&_.friday-tiptap-editor]:text-[14px] [&_.friday-tiptap-editor]:leading-[1.5]">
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

            <div className="flex items-center justify-end gap-1.5 px-2.5 pb-2 pt-0.5">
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
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-black/[0.06] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent dark:hover:bg-white/[0.08]"
              >
                <ImageIcon className="h-[18px] w-[18px]" strokeWidth={1.75} />
              </button>

              <button
                type="button"
                disabled={isReadOnly || !canSendMessage}
                onClick={onSend}
                aria-label="发送消息"
                title="发送消息 (Enter)"
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all disabled:cursor-not-allowed ${
                  !isReadOnly && canSendMessage
                    ? 'bg-primary text-primary-foreground shadow-sm hover:opacity-90'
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

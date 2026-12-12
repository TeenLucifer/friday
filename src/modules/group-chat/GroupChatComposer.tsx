import { useEffect, useRef } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  RefObject,
} from 'react';
import type { JSONContent } from '@tiptap/core';
import { AlertCircle, CornerUpLeft, Eye, Lock } from 'lucide-react';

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
import type { SerializedComposerDoc } from '@/modules/group-chat/tiptap/composerDocCodec';
import {
  GroupChatTiptapEditor,
  type GroupChatComposerEditorHandle,
} from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import type { MentionSuggestionControllerState } from '@/modules/group-chat/tiptap/mentionSuggestion';
import { getPokemonAvatarForTask } from '@/modules/group-chat/pokemonAvatars';
import type { GroupChannelSummary, GroupMemberRecord } from '@/shared/types';
import {
  PixelAtIcon,
  PixelCloseIcon,
  PixelImageIcon,
  PixelSendIcon,
} from '@/shared/ui';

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
    'linear-gradient(to bottom, hsl(var(--background)) 0%, hsl(var(--background)) 71%, hsl(var(--card)) 71%, hsl(var(--card)) 100%)',
};

/**
 * Heroic 1.5x Pokémon dialogue-frame pixel nameplate perched on the top border of the chat composer,
 * unifying target identity and live busy/processing status into a single crisp row:
 * - Single DM (User ↔ Agent): perched 28px pixel sprite + 14px pixel zh-Hans name + 11px Silkscreen Pokédex #ID (+ inline busy status when active).
 * - Dual DM (Agent ↔ Agent / Friday ↔ Agent): twin perched 28px pixel sprites + `A ↔ B` (+ inline busy status when active).
 * - Main Group: 24px 16x16 pixel Master Ball + `大师球` (+ inline busy actor sprites & status when active, or faint `ALL` when idle).
 * - Project Group: 24px pixel Poké Ball + `项目群` (+ inline busy actor sprites & status when active, or faint `TEAM` when idle).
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

/** Crisp 4px L-shaped pixel corner brackets that illuminate subtly when the chat composer is focused. */
export function GroupChatComposerCornerBrackets() {
  return (
    <>
      <span
        aria-hidden="true"
        data-composer-corner="tl"
        className="pointer-events-none absolute -left-[1px] -top-[1px] h-1.5 w-1.5 border-l-2 border-t-2 border-primary/85 opacity-0 transition-opacity group-focus-within/composer:opacity-100"
      />
      <span
        aria-hidden="true"
        data-composer-corner="tr"
        className="pointer-events-none absolute -right-[1px] -top-[1px] h-1.5 w-1.5 border-r-2 border-t-2 border-primary/85 opacity-0 transition-opacity group-focus-within/composer:opacity-100"
      />
      <span
        aria-hidden="true"
        data-composer-corner="bl"
        className="pointer-events-none absolute -bottom-[1px] -left-[1px] h-1.5 w-1.5 border-b-2 border-l-2 border-primary/85 opacity-0 transition-opacity group-focus-within/composer:opacity-100"
      />
      <span
        aria-hidden="true"
        data-composer-corner="br"
        className="pointer-events-none absolute -bottom-[1px] -right-[1px] h-1.5 w-1.5 border-b-2 border-r-2 border-primary/85 opacity-0 transition-opacity group-focus-within/composer:opacity-100"
      />
    </>
  );
}

export type GroupChatComposerProps = {
  activeChannel: GroupChannelSummary;
  channelDisplay: ChannelDisplayInfo;
  members: readonly GroupMemberRecord[];
  agentAvatarIndex: AgentAvatarIndex;
  busyChannelByMember: ReadonlyMap<string, string>;
  busyStatus: ComposerBusyStatus | null;
  isProjectGroup: boolean;
  isMainGroup: boolean;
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
  onTriggerAtMention: () => void;
  onSend: () => void;
};

/** Bottom composer dock for GroupChatPanel: error strip, @mention popover, image drop/preview tray, Tiptap inline-mention editor, and send controls. */
export function GroupChatComposer({
  activeChannel,
  channelDisplay,
  members,
  agentAvatarIndex,
  busyChannelByMember,
  busyStatus,
  isProjectGroup,
  isMainGroup,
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
  onTriggerAtMention,
  onSend,
}: GroupChatComposerProps) {
  const effectiveReadOnlyReason = isReadOnly
    ? (readOnlyReason ?? (isTransparentAgentDm ? 'oversight' : 'archived'))
    : (isTransparentAgentDm ? 'oversight' : null);
  const isOversightReadOnly = effectiveReadOnlyReason === 'oversight' || isTransparentAgentDm;
  const isOwnerOfflineReadOnly = effectiveReadOnlyReason === 'owner_offline';
  const editorPlaceholder = isOwnerOfflineReadOnly
    ? '所属节点当前离线，仅支持查看历史记录…'
    : isReadOnly
      ? '该项目已结项归档，仅支持查看历史记录…'
      : isDraggingImages
        ? '松开即可上传图片…'
        : isProjectGroup
          ? `在 ${channelDisplay.title} 中发消息，输入 @ 提及项目成员，可粘贴截图，Enter 发送…`
          : isMainGroup
            ? '发消息到工作群，输入 @ 提及星期五或在线成员，可粘贴或拖放图片，Enter 发送…'
            : `给 ${channelDisplay.title} 发消息，可粘贴截图，Enter 发送…`;

  const hasPerchedNameplate =
    channelDisplay.avatarMode !== 'group' || Boolean(!isReadOnly && busyStatus);

  const composerCardRef = useRef<HTMLDivElement | null>(null);
  const extractImageFilesRef = useRef(extractImageFiles);
  const onPasteImagesRef = useRef(onPasteImages);
  extractImageFilesRef.current = extractImageFiles;
  onPasteImagesRef.current = onPasteImages;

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
      const cardEl = composerCardRef.current;
      if (!cardEl) return;
      if (typeof cardEl.checkVisibility === 'function' && !cardEl.checkVisibility()) {
        return;
      }
      const targetEl = event.target instanceof Element ? event.target : null;
      if (
        targetEl
        && (
          cardEl.contains(targetEl)
          || targetEl.closest('input, textarea, [contenteditable="true"], .xterm')
        )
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
        className="shrink-0 border-t border-border/60 bg-muted/35 px-3 py-3 sm:px-6"
      >
        <div
          data-testid="group-chat-oversight-readonly-banner"
          role="status"
          className="flex items-center justify-center gap-2 rounded-[4px] border border-border/75 bg-card/90 px-3.5 py-2 text-xs text-muted-foreground shadow-sm"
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
        <div className="border-t border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive sm:px-6">
          {errorBannerMessage}
        </div>
      )}

      {noticeBanner && !errorBannerMessage && (
        <div
          data-testid="group-chat-send-notice-banner"
          role="status"
          className={`flex items-center justify-between gap-2 border-t px-3 py-1.5 text-xs sm:px-6 ${
            noticeBanner.kind === 'warning'
              ? 'border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200'
              : 'border-sky-500/30 bg-sky-500/10 text-sky-800 dark:text-sky-200'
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

      <footer className={`shrink-0 bg-background px-3 pb-3 sm:px-6 sm:pb-4 ${hasPerchedNameplate ? 'pt-7' : 'pt-2.5'}`}>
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
            className={`group/composer relative rounded-[4px] border bg-card transition-all ${
              isReadOnly
                ? 'border-border/65 bg-muted/30'
                : isDraggingImages
                  ? 'border-primary ring-2 ring-primary/25 focus-within:border-primary/70 focus-within:shadow-[2px_2px_0_0_hsl(var(--primary)/0.25)]'
                  : 'border-border/75 focus-within:border-primary/70 focus-within:shadow-[2px_2px_0_0_hsl(var(--primary)/0.25)]'
            }`}
          >
            <GroupChatComposerNameplate
              channel={activeChannel}
              members={members}
              agentAvatarIndex={agentAvatarIndex}
              busyChannelByMember={busyChannelByMember}
              busyStatus={isReadOnly ? null : busyStatus}
            />
            {!isReadOnly && <GroupChatComposerCornerBrackets />}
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
                className="mx-3 mt-4 flex items-center gap-1.5 rounded-[4px] border border-border/75 bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground"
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
                className="mx-3 mt-3.5 flex items-center justify-between gap-2 rounded-[4px] border border-border/70 border-l-2 border-l-primary bg-muted/50 px-2.5 py-1.5 text-xs"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <CornerUpLeft className="h-3.5 w-3.5 shrink-0 text-primary/80" />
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
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <PixelCloseIcon className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}

            {pendingImages.length > 0 && (
              <div
                data-testid="group-chat-pending-images"
                className="flex flex-wrap gap-2 px-3.5 pt-4"
              >
                {pendingImages.map((image) => (
                  <div
                    key={image.id}
                    data-testid="group-chat-pending-image-item"
                    data-upload-status={image.status}
                    className="group relative h-16 w-16 overflow-hidden rounded-lg border border-border/70 bg-muted/40 shadow-sm"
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
                      className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-sm bg-black/65 text-white transition-colors hover:bg-black/85"
                    >
                      <PixelCloseIcon className="h-2.5 w-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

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

            <div className="flex min-w-0 items-center justify-between gap-1.5 px-2.5 pb-2.5 pt-1 sm:gap-2 sm:px-3">
              <div className="flex min-w-0 items-center gap-0.5 sm:gap-1">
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
                  className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
                >
                  <PixelImageIcon className="h-3.5 w-3.5 shrink-0" />
                  <span>图片</span>
                </button>

                <button
                  type="button"
                  disabled={isReadOnly}
                  aria-label="插入 @"
                  title={
                    isOwnerOfflineReadOnly
                      ? '所属节点当前离线，暂不支持提及成员'
                      : isReadOnly
                        ? '已归档项目群为只读'
                        : '输入 @ 提及成员'
                  }
                  onClick={onTriggerAtMention}
                  className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
                >
                  <PixelAtIcon className="h-3.5 w-3.5 shrink-0" />
                  <span>提及</span>
                </button>
              </div>

              <div className="flex shrink-0 items-center gap-2 sm:gap-2.5">
                {!isReadOnly && (
                  <span className="hidden text-[11px] text-muted-foreground/75 sm:inline">
                    Enter 发送 · Shift+Enter 换行
                  </span>
                )}
                <button
                  type="button"
                  disabled={isReadOnly || !canSendMessage}
                  onClick={onSend}
                  aria-label="发送消息"
                  className="friday-pixel-btn inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35"
                >
                  {isSending ? <PixelBusyMatrix className="h-3 w-3 shrink-0" /> : <PixelSendIcon className="h-3.5 w-3.5 shrink-0" />}
                  <span>发送</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </footer>
    </>
  );
}

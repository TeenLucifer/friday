import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
} from 'react';
import { AlertCircle, Users, X } from 'lucide-react';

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
import type {
  PendingChatImage,
  SelectedComposerMention,
} from '@/modules/group-chat/context/GroupChatContext';
import {
  LEAGUE_BADGE_OPTION,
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
  const display = resolveChannelDisplay(channel);
  const statusOptions = busyChannelByMember
    ? { channelId: channel.id, busyChannelByMember }
    : undefined;

  if (display.avatarMode === 'group') {
    const isMainGroup = channel.id === 'group';
    const channelAvatar = isMainGroup
      ? LEAGUE_BADGE_OPTION.value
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
          <span className="truncate text-[13px] font-semibold leading-none text-foreground/90">
            {nameplateTitle}
          </span>
          {busyStatus && (
            <span
              data-testid="group-chat-typing-indicator"
              role="status"
              aria-live="polite"
              className="inline-flex min-w-0 items-center gap-1.5 text-[11px] leading-none text-emerald-600 dark:text-emerald-400"
            >
              <span aria-hidden="true" className="text-muted-foreground/45">·</span>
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
          )}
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
  errorBannerMessage: string | null;
  draft: string;
  pendingImages: readonly PendingChatImage[];
  selectedMentions: readonly SelectedComposerMention[];
  isDraggingImages: boolean;
  isSending: boolean;
  canSendMessage: boolean;
  mentionMenuOpen: boolean;
  visibleMentionCandidates: MentionCandidate[];
  safeMentionIndex: number;
  textareaRef: RefObject<HTMLTextAreaElement>;
  fileInputRef: RefObject<HTMLInputElement>;
  onHighlightMention: (index: number) => void;
  onSelectMention: (candidate: MentionCandidate) => void;
  onRemoveMention: (mentionId: string) => void;
  onDraftChange: (value: string, selectionStart: number | null) => void;
  onSyncMentionAtCaret: (value: string, selectionStart: number | null) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (value: string, selectionStart: number | null) => void;
  onComposerKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
  onComposerPaste: (event: ReactClipboardEvent<HTMLTextAreaElement>) => void;
  onComposerDragOver: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDragLeave: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDrop: (event: ReactDragEvent<HTMLDivElement>) => void;
  onFileInputChange: (event: ReactChangeEvent<HTMLInputElement>) => void;
  onPreviewPendingImage: (src: string, filename: string) => void;
  onRemovePendingImage: (id: string) => void;
  onTriggerAtMention: () => void;
  onSend: () => void;
};

/** Bottom composer dock for GroupChatPanel: error strip, @mention popover, image drop/preview tray, textarea, and send controls. */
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
  errorBannerMessage,
  draft,
  pendingImages,
  selectedMentions,
  isDraggingImages,
  isSending,
  canSendMessage,
  mentionMenuOpen,
  visibleMentionCandidates,
  safeMentionIndex,
  textareaRef,
  fileInputRef,
  onHighlightMention,
  onSelectMention,
  onRemoveMention,
  onDraftChange,
  onSyncMentionAtCaret,
  onCompositionStart,
  onCompositionEnd,
  onComposerKeyDown,
  onComposerPaste,
  onComposerDragOver,
  onComposerDragLeave,
  onComposerDrop,
  onFileInputChange,
  onPreviewPendingImage,
  onRemovePendingImage,
  onTriggerAtMention,
  onSend,
}: GroupChatComposerProps) {
  return (
    <>
      {errorBannerMessage && (
        <div className="border-t border-destructive/30 bg-destructive/10 px-5 py-1.5 text-xs text-destructive sm:px-6">
          {errorBannerMessage}
        </div>
      )}

      <footer className="shrink-0 bg-background px-5 pb-4 pt-7 sm:px-6">
        <div className="relative">
          {mentionMenuOpen && (
            <GroupChatMentionMenu
              candidates={visibleMentionCandidates}
              highlightedIndex={safeMentionIndex}
              onHighlight={onHighlightMention}
              onSelect={onSelectMention}
            />
          )}

          <div
            data-testid="group-chat-composer-card"
            onDragOver={onComposerDragOver}
            onDragLeave={onComposerDragLeave}
            onDrop={onComposerDrop}
            className={`group/composer relative rounded-[4px] border bg-card transition-all focus-within:border-primary/70 focus-within:shadow-[2px_2px_0_0_hsl(var(--primary)/0.25)] ${
              isDraggingImages
                ? 'border-primary ring-2 ring-primary/25'
                : 'border-border/75'
            }`}
          >
            <GroupChatComposerNameplate
              channel={activeChannel}
              members={members}
              agentAvatarIndex={agentAvatarIndex}
              busyChannelByMember={busyChannelByMember}
              busyStatus={busyStatus}
            />
            <GroupChatComposerCornerBrackets />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              multiple
              aria-label="选择聊天图片"
              data-testid="group-chat-image-input"
              onChange={onFileInputChange}
              className="hidden"
            />

            {selectedMentions.length > 0 && (
              <div
                data-testid="composer-mention-pills"
                aria-label="已选择的提及成员"
                className="flex flex-wrap items-center gap-1.5 border-b border-border/50 px-3.5 pb-2 pt-4"
              >
                {selectedMentions.map((mention) => (
                  <span
                    key={mention.id}
                    data-testid={`composer-mention-pill-${mention.id}`}
                    data-mention-id={mention.id}
                    className={`inline-flex max-w-full items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] font-medium leading-none ${
                      mention.isAll
                        ? 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        : 'border-primary/30 bg-primary/10 text-primary'
                    }`}
                  >
                    {mention.isAll ? (
                      <Users aria-hidden="true" className="h-3 w-3 shrink-0" />
                    ) : (
                      <PokemonAvatar
                        taskId={mention.taskId}
                        nodeId={mention.nodeId}
                        sessionId={mention.sessionId}
                        avatarPokemonId={mention.avatarPokemonId}
                        label={mention.displayName}
                        size="xs"
                        boxClassName="h-4 w-4"
                      />
                    )}
                    <span className="truncate">@{mention.displayName}</span>
                    {mention.nodeTag && (
                      <span className="font-pixel shrink-0 rounded bg-background/70 px-1 py-0.5 text-[8px] leading-none text-muted-foreground">
                        {mention.nodeTag}
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label={`移除提及 ${mention.displayName}`}
                      title={`移除 @${mention.displayName}`}
                      data-testid={`composer-mention-pill-remove-${mention.id}`}
                      onClick={() => onRemoveMention(mention.id)}
                      className="ml-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full text-current opacity-70 transition-opacity hover:bg-background/60 hover:opacity-100"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {pendingImages.length > 0 && (
              <div
                data-testid="group-chat-pending-images"
                className={`flex flex-wrap gap-2 px-3.5 ${selectedMentions.length > 0 ? 'pt-2.5' : 'pt-4'}`}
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

            <textarea
              ref={textareaRef}
              aria-label="发送工作群消息"
              rows={3}
              value={draft}
              onChange={(event) => {
                onDraftChange(event.target.value, event.target.selectionStart);
              }}
              onPaste={onComposerPaste}
              onClick={(event) => {
                onSyncMentionAtCaret(event.currentTarget.value, event.currentTarget.selectionStart);
              }}
              onKeyUp={(event) => {
                if (
                  event.key === 'ArrowLeft'
                  || event.key === 'ArrowRight'
                  || event.key === 'Home'
                  || event.key === 'End'
                ) {
                  onSyncMentionAtCaret(event.currentTarget.value, event.currentTarget.selectionStart);
                }
              }}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={(event) => {
                onCompositionEnd(event.currentTarget.value, event.currentTarget.selectionStart);
              }}
              onKeyDown={onComposerKeyDown}
              placeholder={
                isDraggingImages
                  ? '松开即可上传图片…'
                  : isProjectGroup
                    ? `在 ${channelDisplay.title} 中发消息，输入 @ 提及项目成员，可粘贴截图，Enter 发送…`
                    : isMainGroup
                      ? '发消息到工作群，输入 @ 提及星期五或在线成员，可粘贴或拖放图片，Enter 发送…'
                      : isTransparentAgentDm
                        ? `在 ${channelDisplay.title} 中插话发消息，可粘贴截图，Enter 发送…`
                        : `给 ${channelDisplay.title} 发消息，可粘贴截图，Enter 发送…`
              }
              className="max-h-[220px] min-h-[88px] w-full resize-none bg-transparent px-4 pb-2 pt-4 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
            />

            <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label="上传图片"
                  title="上传图片（也支持 Cmd+V 粘贴截图或拖放）"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <PixelImageIcon className="h-3.5 w-3.5" />
                  <span>图片</span>
                </button>

                <button
                  type="button"
                  aria-label="插入 @"
                  title="输入 @ 提及成员"
                  onClick={onTriggerAtMention}
                  className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <PixelAtIcon className="h-3.5 w-3.5" />
                  <span>提及</span>
                </button>
              </div>

              <div className="flex items-center gap-2.5">
                <span className="hidden text-[11px] text-muted-foreground/75 sm:inline">
                  Enter 发送 · Shift+Enter 换行
                </span>
                <button
                  type="button"
                  disabled={!canSendMessage}
                  onClick={onSend}
                  aria-label="发送消息"
                  className="friday-pixel-btn inline-flex h-8 items-center justify-center gap-1.5 bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35"
                >
                  {isSending ? <PixelBusyMatrix className="h-3 w-3 shrink-0" /> : <PixelSendIcon className="h-3.5 w-3.5" />}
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

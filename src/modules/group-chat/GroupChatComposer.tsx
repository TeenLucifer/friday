import { useEffect, useRef } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  RefObject,
} from 'react';
import type { JSONContent } from '@tiptap/core';
import { AlertCircle, CornerUpLeft, Image as ImageIcon, Lock } from 'lucide-react';

import {
  lookupAuthoritativeAvatarPokemonId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  resolveChannelDisplay,
  resolveParticipantStatus,
  type ChannelDisplayInfo,
} from '@/modules/group-chat/channelDisplay';
import type { ComposerReplyQuote } from '@/modules/group-chat/chatContextMenuHelpers';
import type {
  ChannelComposerDraft,
  PendingChatImage,
} from '@/modules/group-chat/context/GroupChatContext';
import {
  PixelBusyMatrix,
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
import { normalizePeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary, GroupMemberRecord } from '@/shared/types';
import { PixelCloseIcon } from '@/shared/ui';

export type ComposerBusyActor = {
  key: string;
  taskId: string;
  nodeId: string;
  agentId?: string | null;
  sessionId: string | null;
  provider?: string | null;
  cwd?: string | null;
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
  /** Key (`actor.key` / `agentId` / `sessionId`) of the employee currently being peeked in the companion terminal drawer. */
  activePeekingActorKey?: string | null;
  /** Invoked when clicking a perched sprite to open/focus the companion terminal without stealing composer focus. */
  onPeekActor?: (actor: ComposerBusyActor) => void;
};

const MAX_VISIBLE_GROUP_BUSY_SPRITES = 5;

function dispatchCompanionTerminalPeek(actor: ComposerBusyActor, resolvedPokemonId?: number | null) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('friday:open-companion-terminal', {
      detail: {
        nodeId: actor.nodeId,
        taskId: actor.taskId,
        agentId: actor.agentId ?? undefined,
        sessionId: actor.sessionId ?? undefined,
        provider: actor.provider ?? undefined,
        cwd: actor.cwd ?? undefined,
        label: actor.displayName,
        avatarPokemonId: resolvedPokemonId ?? actor.avatarPokemonId ?? undefined,
        focus: false,
      },
    }),
  );
}

/**
 * Pixel Pokémon dialogue-frame nameplate perched on the top-left border of the L1 GBA chat composer:
 * - Idle channels (both group and 1v1 DM): collapsed (returns null) to keep the dialogue frame spotless.
 * - Busy members (group / single DM / dual DM): up to 5 non-overlapping bouncing 32px clickable sprites + PixelBusyMatrix.
 * - Clicking any perched sprite uses `onMouseDown={(e) => e.preventDefault()}` and dispatches
 *   `friday:open-companion-terminal` (`focus: false`) so Tiptap draft & cursor never lose focus.
 */
export function GroupChatComposerNameplate({
  channel,
  members,
  agentAvatarIndex,
  busyChannelByMember,
  busyStatus = null,
  activePeekingActorKey = null,
  onPeekActor,
}: GroupChatComposerNameplateProps) {
  const display = resolveChannelDisplay(channel, agentAvatarIndex);
  const statusOptions = busyChannelByMember
    ? { channelId: channel.id, busyChannelByMember }
    : undefined;

  const isActorPeeking = (actor: ComposerBusyActor): boolean => {
    if (!activePeekingActorKey) return false;
    const trimmedKey = activePeekingActorKey.trim();
    if (!trimmedKey) return false;
    if (trimmedKey === actor.key) return true;

    const normActorNode = normalizePeerId(actor.nodeId);
    // Strict `(nodeId, agentId)` identity matching so cross-node agents sharing the same bare
    // `agentId` never highlight simultaneously (UX-13).
    if (actor.agentId) {
      const cleanAgentId = actor.agentId.trim();
      if (trimmedKey.startsWith('agent:')) {
        const parts = trimmedKey.split(':');
        if (parts.length >= 3 && parts[2] === cleanAgentId && normalizePeerId(parts[1]) === normActorNode) {
          return true;
        }
      } else {
        const colonIdx = trimmedKey.indexOf(':');
        if (colonIdx > 0) {
          const keyNode = normalizePeerId(trimmedKey.slice(0, colonIdx));
          const keyRest = trimmedKey.slice(colonIdx + 1);
          if (keyNode === normActorNode && keyRest === cleanAgentId) {
            return true;
          }
        }
      }
    }

    if (actor.sessionId) {
      const cleanSessionId = actor.sessionId.trim();
      if (
        trimmedKey === `${normActorNode}:${cleanSessionId}`
        || trimmedKey === `${normActorNode}:${actor.taskId}:${cleanSessionId}`
        || trimmedKey === cleanSessionId
      ) {
        return true;
      }
    }

    return false;
  };

  const triggerPeek = (actor: ComposerBusyActor, resolvedPokemonId: number) => {
    if (onPeekActor) {
      onPeekActor({ ...actor, avatarPokemonId: resolvedPokemonId });
    } else {
      dispatchCompanionTerminalPeek(actor, resolvedPokemonId);
    }
  };

  if (display.avatarMode === 'group') {
    if (!busyStatus || busyStatus.items.length === 0) {
      return null;
    }
    const visibleItems = busyStatus.items.slice(0, MAX_VISIBLE_GROUP_BUSY_SPRITES);
    const overflowItems = busyStatus.items.slice(MAX_VISIBLE_GROUP_BUSY_SPRITES);

    return (
      <div
        data-testid="chat-composer-nameplate"
        data-nameplate-mode="group"
        className="pointer-events-none absolute -top-[30px] left-3 z-10 inline-flex max-w-[calc(100%-24px)] select-none items-end gap-1.5 leading-none"
      >
        <span
          data-testid="group-chat-typing-indicator"
          role="status"
          aria-live="polite"
          aria-label={busyStatus.label}
          className="inline-flex min-w-0 items-end gap-1.5 text-emerald-600 dark:text-emerald-400"
        >
          <span className="pointer-events-auto inline-flex shrink-0 items-end gap-1">
            {visibleItems.map((item) => {
              const resolvedPokemonId =
                lookupAuthoritativeAvatarPokemonId(
                  { nodeId: item.nodeId, agentId: item.agentId, taskId: item.taskId, sessionId: item.sessionId },
                  agentAvatarIndex,
                ) ?? item.avatarPokemonId;
              const spec = getPokemonAvatarForTask(
                item.taskId,
                item.nodeId,
                item.displayName,
                item.sessionId,
                resolvedPokemonId,
              );
              const peeking = isActorPeeking(item);
              return (
                <button
                  key={item.key}
                  type="button"
                  data-testid="chat-composer-nameplate-sprite-btn"
                  data-peeking={peeking ? 'true' : 'false'}
                  aria-label={`查看 ${item.displayName} 终端`}
                  title={`${item.displayName} · 点击查看终端`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => triggerPeek(item, spec.id)}
                  className="relative inline-flex shrink-0 cursor-pointer items-end border-0 bg-transparent p-0 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                >
                  <img
                    src={spec.src}
                    alt={item.displayName}
                    title={item.displayName}
                    data-testid="chat-composer-nameplate-sprite"
                    data-pokemon-id={spec.id}
                    data-perch-busy="true"
                    style={{ imageRendering: 'pixelated' }}
                    className="friday-pixel-perch-busy h-8 w-8 shrink-0 object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.32)] [image-rendering:pixelated]"
                  />
                  {peeking && (
                    <span
                      aria-hidden="true"
                      data-testid="chat-composer-nameplate-peek-bar"
                      className="pointer-events-none absolute bottom-0 left-1/2 h-[3px] w-[27px] -translate-x-1/2 bg-[var(--gba-gold)]"
                    />
                  )}
                </button>
              );
            })}
          </span>
          {overflowItems.length > 0 && (
            <span
              data-testid="chat-composer-busy-overflow"
              title={overflowItems.map((item) => item.displayName).join('、')}
              className="pointer-events-auto mb-[5px] shrink-0 bg-[var(--surface-active)] px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-muted-foreground [clip-path:var(--gba-cut-sm)]"
            >
              +{overflowItems.length}
            </span>
          )}
          <span className="mb-[7px] inline-flex shrink-0 items-center">
            <PixelBusyMatrix className="h-3 w-3 shrink-0" />
          </span>
        </span>
      </div>
    );
  }

  if (display.avatarMode === 'dual' && display.primaryAgent && display.secondaryAgent) {
    const first = display.primaryAgent;
    const second = display.secondaryAgent;
    const firstStatus = resolveParticipantStatus(first, members, statusOptions);
    const secondStatus = resolveParticipantStatus(second, members, statusOptions);
    const isAnyBusy = firstStatus === 'busy' || secondStatus === 'busy' || Boolean(busyStatus && busyStatus.items.length > 0);
    if (!isAnyBusy) {
      return null;
    }
    const dualEntries = [
      { participant: first, status: firstStatus },
      { participant: second, status: secondStatus },
    ].filter((entry) => entry.status === 'busy' || (busyStatus?.items.length ?? 0) > 0);

    return (
      <div
        data-testid="chat-composer-nameplate"
        data-nameplate-mode="dual"
        className="pointer-events-none absolute -top-[30px] left-3 z-10 inline-flex max-w-[calc(100%-24px)] select-none items-end gap-1.5 leading-none"
      >
        <span
          data-testid="group-chat-typing-indicator"
          role="status"
          aria-live="polite"
          aria-label={busyStatus?.label || '对方正在处理中…'}
          className="inline-flex min-w-0 items-end gap-1.5 text-emerald-600 dark:text-emerald-400"
        >
          <span className="pointer-events-auto inline-flex shrink-0 items-end gap-1">
            {dualEntries.map(({ participant, status }) => {
              const pMeta = participant as typeof participant & { agentId?: string | null };
              const resolvedPokemonId = resolveParticipantAvatarPokemonId(participant, members, agentAvatarIndex);
              const spec = getPokemonAvatarForTask(
                participant.taskId,
                participant.nodeId,
                participant.label,
                participant.sessionId,
                resolvedPokemonId,
              );
              const actor: ComposerBusyActor = {
                key: participant.key,
                taskId: participant.taskId || pMeta.agentId || '',
                nodeId: participant.nodeId,
                agentId: pMeta.agentId ?? null,
                sessionId: participant.sessionId ?? null,
                avatarPokemonId: spec.id,
                isOwner: participant.kind === 'owner',
                displayName: participant.label || spec.name,
              };
              const peeking = isActorPeeking(actor);
              return (
                <button
                  key={participant.key}
                  type="button"
                  data-testid="chat-composer-nameplate-sprite-btn"
                  data-peeking={peeking ? 'true' : 'false'}
                  aria-label={`查看 ${actor.displayName} 终端`}
                  title={`${actor.displayName} · 点击查看终端`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => triggerPeek(actor, spec.id)}
                  className="relative inline-flex shrink-0 cursor-pointer items-end border-0 bg-transparent p-0 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary"
                >
                  <img
                    src={spec.src}
                    alt={actor.displayName}
                    title={actor.displayName}
                    data-testid="chat-composer-nameplate-sprite"
                    data-pokemon-id={spec.id}
                    data-perch-busy={status === 'busy' ? 'true' : 'false'}
                    style={{ imageRendering: 'pixelated' }}
                    className={`h-8 w-8 shrink-0 object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.32)] [image-rendering:pixelated] ${
                      status === 'busy'
                        ? 'friday-pixel-perch-busy'
                        : status === 'offline'
                          ? 'opacity-60 grayscale'
                          : ''
                    }`}
                  />
                  {peeking && (
                    <span
                      aria-hidden="true"
                      data-testid="chat-composer-nameplate-peek-bar"
                      className="pointer-events-none absolute bottom-0 left-1/2 h-[3px] w-[27px] -translate-x-1/2 bg-[var(--gba-gold)]"
                    />
                  )}
                </button>
              );
            })}
          </span>
          <span className="mb-[7px] inline-flex shrink-0 items-center">
            <PixelBusyMatrix className="h-3 w-3 shrink-0" />
          </span>
        </span>
      </div>
    );
  }

  if (display.primaryAgent) {
    const target = display.primaryAgent;
    const status = resolveParticipantStatus(target, members, statusOptions);
    const isBusy = status === 'busy' || Boolean(busyStatus && busyStatus.items.length > 0);
    // Single DM collapses the nameplate completely when idle (per v3.4.2 spec).
    if (!isBusy) {
      return null;
    }
    const targetMeta = target as typeof target & { agentId?: string | null };
    const busyActor = busyStatus?.items[0];
    const resolvedPokemonId = resolveParticipantAvatarPokemonId(target, members, agentAvatarIndex);
    const spec = getPokemonAvatarForTask(
      target.taskId,
      target.nodeId,
      target.label,
      target.sessionId,
      resolvedPokemonId,
    );
    const actor: ComposerBusyActor = busyActor ?? {
      key: target.key,
      taskId: target.taskId || targetMeta.agentId || '',
      nodeId: target.nodeId,
      agentId: targetMeta.agentId ?? null,
      sessionId: target.sessionId ?? null,
      avatarPokemonId: spec.id,
      isOwner: target.kind === 'owner',
      displayName: target.label || spec.name,
    };
    const peeking = isActorPeeking(actor);

    return (
      <div
        data-testid="chat-composer-nameplate"
        data-nameplate-mode="single"
        className="pointer-events-none absolute -top-[30px] left-3 z-10 inline-flex max-w-[calc(100%-24px)] select-none items-end gap-1.5 leading-none"
      >
        <span
          data-testid="group-chat-typing-indicator"
          role="status"
          aria-live="polite"
          aria-label={busyStatus?.label || '对方正在处理中…'}
          className="inline-flex min-w-0 items-end gap-1.5 text-emerald-600 dark:text-emerald-400"
        >
          <button
            type="button"
            data-testid="chat-composer-nameplate-sprite-btn"
            data-peeking={peeking ? 'true' : 'false'}
            aria-label={`查看 ${actor.displayName} 终端`}
            title={`${actor.displayName} · 点击查看终端`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => triggerPeek(actor, spec.id)}
            className="pointer-events-auto relative inline-flex shrink-0 cursor-pointer items-end border-0 bg-transparent p-0 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary"
          >
            <img
              src={spec.src}
              alt={actor.displayName}
              title={actor.displayName}
              data-testid="chat-composer-nameplate-sprite"
              data-pokemon-id={spec.id}
              data-perch-busy="true"
              style={{ imageRendering: 'pixelated' }}
              className="friday-pixel-perch-busy h-8 w-8 shrink-0 object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.32)] [image-rendering:pixelated]"
            />
            {peeking && (
              <span
                aria-hidden="true"
                data-testid="chat-composer-nameplate-peek-bar"
                className="pointer-events-none absolute bottom-0 left-1/2 h-[3px] w-[27px] -translate-x-1/2 bg-[var(--gba-gold)]"
              />
            )}
          </button>
          <span className="mb-[7px] inline-flex shrink-0 items-center">
            <PixelBusyMatrix className="h-3 w-3 shrink-0" />
          </span>
        </span>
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
  activePeekingActorKey?: string | null;
  onPeekActor?: (actor: ComposerBusyActor) => void;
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
  activePeekingActorKey = null,
  onPeekActor,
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
  isSending: _isSending,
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
  const editorPlaceholder = isDraggingImages ? '松开上传图片…' : '发消息…';

  const statusOptions = busyChannelByMember
    ? { channelId: activeChannel.id, busyChannelByMember }
    : undefined;
  const isSingleDmBusy =
    channelDisplay.avatarMode === 'single'
    && Boolean(
      (busyStatus && busyStatus.items.length > 0)
      || (channelDisplay.primaryAgent
        && resolveParticipantStatus(channelDisplay.primaryAgent, members, statusOptions) === 'busy'),
    );
  const isDualDmBusy =
    channelDisplay.avatarMode === 'dual'
    && Boolean(
      (busyStatus && busyStatus.items.length > 0)
      || (channelDisplay.primaryAgent
        && resolveParticipantStatus(channelDisplay.primaryAgent, members, statusOptions) === 'busy')
      || (channelDisplay.secondaryAgent
        && resolveParticipantStatus(channelDisplay.secondaryAgent, members, statusOptions) === 'busy'),
    );
  const hasPerchedNameplate = isOversightReadOnly
    ? isDualDmBusy
    : !isReadOnly && (
        channelDisplay.avatarMode === 'group'
          ? Boolean(busyStatus && busyStatus.items.length > 0)
          : isSingleDmBusy || isDualDmBusy
      );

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
          || Boolean(target.closest('.xterm, [contenteditable="true"]')))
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
        className={`shrink-0 overflow-visible bg-[var(--surface-chat)] px-5 pb-4 ${
          hasPerchedNameplate ? 'pt-8' : 'pt-2.5'
        }`}
      >
        <div className="relative min-w-0">
          <div
            data-testid="group-chat-oversight-readonly-banner"
            role="status"
            className="friday-gba-card relative flex items-center justify-center gap-2 px-4 py-2.5 text-xs text-muted-foreground"
          >
            <GroupChatComposerNameplate
              channel={activeChannel}
              members={members}
              agentAvatarIndex={agentAvatarIndex}
              busyChannelByMember={busyChannelByMember}
              busyStatus={busyStatus}
              activePeekingActorKey={activePeekingActorKey}
              onPeekActor={onPeekActor}
            />
            <span className="truncate">旁观模式 · 只读</span>
          </div>
        </div>
      </footer>
    );
  }

  if (isReadOnly) {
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
                ? 'bg-[#FFF4D8] text-[var(--gba-gold-text,#975800)] dark:bg-[#FFD16A]/15'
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
        <footer className="shrink-0 overflow-visible bg-[var(--surface-chat)] px-5 pb-4 pt-2.5">
          <div
            data-testid="group-chat-composer-card"
            data-readonly="true"
            className="friday-gba-card flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs text-muted-foreground"
          >
            <div
              data-testid={
                isOwnerOfflineReadOnly
                  ? 'group-chat-offline-readonly-banner'
                  : 'group-chat-archived-readonly-banner'
              }
              role="status"
              className="flex items-center gap-1.5"
            >
              <Lock className="h-3.5 w-3.5 shrink-0 text-muted-foreground/85" />
              <span>{isOwnerOfflineReadOnly ? '节点离线 · 只读' : '项目已归档 · 只读'}</span>
            </div>
          </div>
        </footer>
      </>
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
              ? 'bg-[#FFF4D8] text-[var(--gba-gold-text,#975800)] dark:bg-[#FFD16A]/15'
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
          hasPerchedNameplate ? 'pt-8' : 'pt-2.5'
        }`}
      >
        <div className="relative min-w-0">
          {mentionMenuOpen && (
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
            data-readonly="false"
            data-dimmed={mentionMenuOpen ? 'true' : 'false'}
            onPaste={handleComposerPaste}
            onDragOver={onComposerDragOver}
            onDragLeave={onComposerDragLeave}
            onDrop={onComposerDrop}
            className={`friday-gba-dialogue relative ${
              isDraggingImages ? 'ring-2 ring-primary/35' : ''
            }`}
          >
            <GroupChatComposerNameplate
              channel={activeChannel}
              members={members}
              agentAvatarIndex={agentAvatarIndex}
              busyChannelByMember={busyChannelByMember}
              busyStatus={busyStatus}
              activePeekingActorKey={activePeekingActorKey}
              onPeekActor={onPeekActor}
            />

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

            {replyQuote && (
              <div
                data-testid="composer-reply-quote-bar"
                className="mx-3 mt-3 flex items-center justify-between gap-2 border-l-2 border-l-primary bg-black/[0.04] px-3 py-1.5 text-xs [clip-path:var(--gba-cut-sm)] dark:bg-white/[0.05]"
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
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-black/[0.07] hover:text-foreground dark:hover:bg-white/[0.10]"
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
                    className="group relative h-14 w-14 overflow-hidden bg-black/[0.06] [clip-path:var(--gba-cut-sm)] dark:bg-white/[0.06]"
                  >
                    {image.previewUrl ? (
                      <button
                        type="button"
                        aria-label={`预览待发送图片 ${image.name}`}
                        title="查看大图"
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
                disabled={false}
                mentionCandidates={allMentionCandidates}
                extractImageFiles={extractImageFiles}
                onDocChange={onDocChange}
                onSuggestionStateChange={onSuggestionStateChange}
                onPasteImages={onPasteImages}
                onDropImages={onDropImages}
                onSend={onSend}
              />
            </div>

            <div className="flex items-center justify-end gap-2 px-3 pb-2.5 pt-0.5">
              <button
                type="button"
                aria-label="上传图片"
                title="上传图片"
                onClick={() => {
                  fileInputRef.current?.click();
                }}
                className="flex h-8 w-8 shrink-0 items-center justify-center text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <ImageIcon className="h-[18px] w-[18px]" strokeWidth={1.75} />
              </button>

              <button
                type="button"
                disabled={!canSendMessage}
                onClick={onSend}
                aria-label="发送消息"
                title="发送消息 (Enter)"
                className={`inline-flex h-8 shrink-0 items-center justify-center gap-1.5 px-4 text-xs transition-all disabled:cursor-not-allowed ${
                  canSendMessage
                    ? 'friday-gba-btn-primary'
                    : 'bg-[#E8EEF6] font-medium text-[#6D7E94] [clip-path:var(--gba-cut-sm)] dark:bg-[var(--surface-active)] dark:text-muted-foreground/50'
                }`}
              >
                <span>发送</span>
              </button>
            </div>
          </div>
        </div>
      </footer>
    </>
  );
}

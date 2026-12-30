import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  RefObject,
} from 'react';
import type { JSONContent } from '@tiptap/core';
import { AlertCircle, Check, ChevronDown, CornerUpLeft, Image as ImageIcon, Lock } from 'lucide-react';

import {
  isArchivedAgentTarget,
  lookupAuthoritativeAgentMeta,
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
import {
  buildOfflineRemoteNodeIdSet,
  isRemoteNodeOffline,
} from '@/modules/group-chat/structuredMentions';
import {
  buildComposerDocFromDraft,
  serializeComposerDoc,
  type SerializedComposerDoc,
} from '@/modules/group-chat/tiptap/composerDocCodec';
import {
  GroupChatTiptapEditor,
  type GroupChatComposerEditorHandle,
} from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import type { MentionSuggestionControllerState } from '@/modules/group-chat/tiptap/mentionSuggestion';
import {
  formatDefaultResponderLabel,
  resolveEffectiveDefaultResponder,
  type GroupChannelDefaultResponder,
} from '@/modules/group-chat/utils/wave3Compat';
import { normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelParticipant,
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
} from '@/shared/types';
import {
  focusIfNotComposing,
  isImeComposing,
  PixelCloseIcon,
  restoreFocusSafely,
  useOverlayLayer,
} from '@/shared/ui';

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
const FRIDAY_QUOTE_TO_CHAT_EVENT = 'friday:quote-to-chat';
const FRIDAY_PENDING_QUOTE_QUEUE_KEY = '__FRIDAY_PENDING_QUOTE_TO_CHAT_QUEUE__';

type IncomingQuoteToChatDetail = {
  text: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  note?: string;
};

type WindowWithPendingQuotes = Window & {
  [FRIDAY_PENDING_QUOTE_QUEUE_KEY]?: IncomingQuoteToChatDetail[];
};

function sanitizeQuoteLineNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.trunc(value);
  return rounded > 0 ? rounded : undefined;
}

function formatIncomingQuoteToChatBlock(detail: IncomingQuoteToChatDetail): string {
  const filePath = typeof detail.filePath === 'string' ? detail.filePath.trim() : '';
  const rawText = typeof detail.text === 'string' ? detail.text.replace(/\r\n/g, '\n').trim() : '';
  const note = typeof detail.note === 'string' ? detail.note.trim() : '';
  if (!rawText && !filePath) return '';

  const startLine = sanitizeQuoteLineNumber(detail.startLine);
  const rawEndLine = sanitizeQuoteLineNumber(detail.endLine);
  const endLine = startLine && rawEndLine ? Math.max(startLine, rawEndLine) : rawEndLine;

  const location = filePath
    ? startLine && endLine && endLine > startLine
      ? `${filePath}:${startLine}-${endLine}`
      : startLine
        ? `${filePath}:${startLine}`
        : filePath
    : '';

  const lines: string[] = [];
  if (location) {
    lines.push(`> \`${location}\``);
  }
  if (rawText) {
    for (const line of rawText.split('\n')) {
      lines.push(line.length > 0 ? `> ${line}` : '>');
    }
  }
  if (note) {
    lines.push(note);
  }
  return lines.join('\n');
}

function isComposerParagraphEmpty(block: JSONContent | undefined): boolean {
  if (!block || block.type !== 'paragraph') return false;
  if (!Array.isArray(block.content) || block.content.length === 0) return true;
  return block.content.every(
    (node) => node.type === 'text' && (!node.text || node.text.trim().length === 0),
  );
}

/**
 * Appends a formatted code/diff quote block to a Tiptap composer doc without overwriting
 * existing draft text or structured `@mention` nodes.
 */
function appendQuoteBlockToComposerDoc(
  currentDoc: JSONContent,
  blockText: string,
): JSONContent {
  const quoteParagraphs: JSONContent[] = blockText.split('\n').map((line) =>
    line.length > 0
      ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
      : { type: 'paragraph' },
  );
  const currentSerialized = serializeComposerDoc(currentDoc);
  if (!currentSerialized.hasContent) {
    return {
      type: 'doc',
      content: [...quoteParagraphs, { type: 'paragraph' }],
    };
  }

  const existingBlocks = Array.isArray(currentDoc.content) ? [...currentDoc.content] : [];
  while (existingBlocks.length > 1 && isComposerParagraphEmpty(existingBlocks[existingBlocks.length - 1])) {
    existingBlocks.pop();
  }
  return {
    type: 'doc',
    content: [...existingBlocks, { type: 'paragraph' }, ...quoteParagraphs, { type: 'paragraph' }],
  };
}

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
  nodes?: readonly GroupMemberNodeStatus[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  busyChannelByMember?: ReadonlyMap<string, string>;
  busyStatus?: ComposerBusyStatus | null;
  activePeekingActorKey?: string | null;
  onPeekActor?: (actor: ComposerBusyActor) => void;
  isProjectGroup?: boolean;
  isArchivedProjectGroup?: boolean;
  isOwnerOffline?: boolean;
  isTransparentAgentDm: boolean;
  /** Optional optimistic/saved override for `activeChannel.defaultResponder` on project groups. */
  defaultResponderOverride?: GroupChannelDefaultResponder | null;
  isUpdatingDefaultResponder?: boolean;
  onChangeDefaultResponder?: (
    value: GroupChannelDefaultResponder | null,
  ) => void | Promise<unknown>;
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
  nodes = [],
  agentAvatarIndex = null,
  busyChannelByMember,
  busyStatus = null,
  activePeekingActorKey = null,
  onPeekActor,
  isProjectGroup = false,
  isArchivedProjectGroup = false,
  isOwnerOffline = false,
  isTransparentAgentDm,
  defaultResponderOverride,
  isUpdatingDefaultResponder = false,
  onChangeDefaultResponder,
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
  const responderTriggerRef = useRef<HTMLButtonElement | null>(null);
  const responderMenuRef = useRef<HTMLDivElement | null>(null);
  const [responderMenuChannelId, setResponderMenuChannelId] = useState<string | null>(null);
  const extractImageFilesRef = useRef(extractImageFiles);
  const onPasteImagesRef = useRef(onPasteImages);
  const activeDraftRef = useRef(activeDraft);
  const onDocChangeRef = useRef(onDocChange);

  const showDefaultResponderControl = Boolean(
    isProjectGroup
    && !isArchivedProjectGroup
    && !isReadOnly
    && !isOversightReadOnly
    && onChangeDefaultResponder,
  );

  // Reset open menu state synchronously when `@` mention opens, owner goes offline, control hides,
  // or channel switches so the popover never zombie-reopens when those conditions clear.
  const [prevResponderResetDeps, setPrevResponderResetDeps] = useState({
    channelId: activeChannel.id,
    mentionMenuOpen,
    isOwnerOffline,
    showDefaultResponderControl,
  });
  if (
    prevResponderResetDeps.channelId !== activeChannel.id
    || prevResponderResetDeps.mentionMenuOpen !== mentionMenuOpen
    || prevResponderResetDeps.isOwnerOffline !== isOwnerOffline
    || prevResponderResetDeps.showDefaultResponderControl !== showDefaultResponderControl
  ) {
    setPrevResponderResetDeps({
      channelId: activeChannel.id,
      mentionMenuOpen,
      isOwnerOffline,
      showDefaultResponderControl,
    });
    if (
      responderMenuChannelId !== null
      && (
        responderMenuChannelId !== activeChannel.id
        || mentionMenuOpen
        || isOwnerOffline
        || !showDefaultResponderControl
      )
    ) {
      setResponderMenuChannelId(null);
    }
  }

  const responderMenuOpen = Boolean(
    showDefaultResponderControl
    && !isOwnerOffline
    && !mentionMenuOpen
    && responderMenuChannelId === activeChannel.id,
  );

  const closeResponderMenuWithFocus = useCallback(() => {
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const focusWasInMenuOrBody =
      !activeEl
      || activeEl === document.body
      || Boolean(responderMenuRef.current?.contains(activeEl));
    setResponderMenuChannelId(null);
    if (focusWasInMenuOrBody && responderTriggerRef.current) {
      const triggerEl = responderTriggerRef.current;
      queueMicrotask(() => {
        restoreFocusSafely(triggerEl);
      });
    }
  }, []);

  useOverlayLayer({
    open: responderMenuOpen,
    kind: 'popover',
    closeOnEscape: true,
    onClose: closeResponderMenuWithFocus,
  });

  // Outside mousedown dismisses quietly without stealing focus from whatever the user clicked.
  useEffect(() => {
    if (!responderMenuOpen || typeof document === 'undefined') return undefined;
    const handleOutsideMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (responderMenuRef.current?.contains(target)) return;
      if (responderTriggerRef.current?.contains(target)) return;
      setResponderMenuChannelId(null);
    };
    document.addEventListener('mousedown', handleOutsideMouseDown);
    return () => document.removeEventListener('mousedown', handleOutsideMouseDown);
  }, [responderMenuOpen]);

  const offlineNodeIds = useMemo(() => buildOfflineRemoteNodeIdSet(nodes), [nodes]);

  const projectResponderAgents = useMemo(() => {
    if (!isProjectGroup) return [];
    const seen = new Set<string>();
    const options: Array<{
      value: `agent:${string}:${string}`;
      label: string;
      roleLabel: string | null;
      offline: boolean;
    }> = [];

    for (const participant of activeChannel.participants ?? []) {
      if (participant.kind === 'user') continue;
      const pMeta = participant as GroupChannelParticipant & {
        agentId?: string | null;
        memberRole?: string | null;
      };
      const nodeId = normalizePeerId(participant.nodeId);
      const rawKey = participant.key?.trim() || '';
      const keyParts = rawKey.startsWith('agent:') ? rawKey.split(':') : [];
      const keyAgentId = keyParts.length === 3 ? (keyParts[2]?.trim() || null) : null;
      const explicitAgentId = pMeta.agentId?.trim() || keyAgentId;
      const authMeta = agentAvatarIndex
        ? lookupAuthoritativeAgentMeta(
            {
              nodeId,
              agentId: explicitAgentId,
              taskId: participant.taskId,
              sessionId: participant.sessionId,
            },
            agentAvatarIndex,
          )
        : null;
      if (
        agentAvatarIndex
        && isArchivedAgentTarget(
          {
            nodeId,
            agentId: explicitAgentId ?? authMeta?.id ?? null,
            taskId: participant.taskId,
            sessionId: participant.sessionId,
            key: participant.key,
          },
          agentAvatarIndex,
        )
      ) {
        continue;
      }
      const agentId = explicitAgentId || authMeta?.id?.trim() || null;
      if (!nodeId || !agentId) continue;
      const value = `agent:${nodeId}:${agentId}` as const;
      if (seen.has(value)) continue;
      seen.add(value);
      const matchedMember = members.find(
        (m) => normalizePeerId(m.nodeId) === nodeId && m.agentId?.trim() === agentId,
      );
      const label =
        authMeta?.name?.trim()
        || participant.label?.trim()
        || matchedMember?.sessionLabel?.trim()
        || agentId;
      const roleLabel =
        pMeta.memberRole?.toLowerCase() === 'pm'
          ? 'PM'
          : authMeta?.isCoordinator || participant.kind === 'owner'
            ? '总控'
            : null;
      options.push({
        value,
        label,
        roleLabel,
        offline: isRemoteNodeOffline(nodeId, offlineNodeIds),
      });
    }
    return options;
  }, [activeChannel.participants, agentAvatarIndex, isProjectGroup, members, offlineNodeIds]);

  const effectiveDefaultResponder = useMemo(
    () =>
      resolveEffectiveDefaultResponder(
        activeChannel,
        isProjectGroup,
        defaultResponderOverride,
      ),
    [activeChannel, defaultResponderOverride, isProjectGroup],
  );

  const defaultResponderDisplayLabel = useMemo(
    () =>
      formatDefaultResponderLabel(effectiveDefaultResponder, (agentKey) => {
        const matched = projectResponderAgents.find((item) => item.value === agentKey);
        return matched?.label ?? null;
      }),
    [effectiveDefaultResponder, projectResponderAgents],
  );

  const handleToggleResponderMenu = () => {
    setResponderMenuChannelId((prev) => (prev === activeChannel.id ? null : activeChannel.id));
  };

  const handleSelectDefaultResponder = (nextValue: GroupChannelDefaultResponder) => {
    setResponderMenuChannelId(null);
    if (nextValue === effectiveDefaultResponder) return;
    void onChangeDefaultResponder?.(nextValue);
  };

  useEffect(() => {
    extractImageFilesRef.current = extractImageFiles;
    onPasteImagesRef.current = onPasteImages;
    activeDraftRef.current = activeDraft;
    onDocChangeRef.current = onDocChange;
  }, [activeDraft, extractImageFiles, onDocChange, onPasteImages]);

  // Contract D (`friday:quote-to-chat`): append formatted code/diff/markdown quotes into the
  // composer without overwriting any existing user draft or structured `@mention` pills.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const applyQuotesBatch = (items: readonly IncomingQuoteToChatDetail[]) => {
      if (isReadOnly || isOversightReadOnly || items.length === 0) return;
      const blocks = items
        .map((item) => formatIncomingQuoteToChatBlock(item))
        .filter((block) => block.length > 0);
      if (blocks.length === 0) return;

      const editor = editorRef.current?.getEditor?.() ?? null;
      let workingDoc: JSONContent =
        editor && !editor.isDestroyed
          ? editor.getJSON()
          : (activeDraftRef.current.doc
            ?? buildComposerDocFromDraft(
              activeDraftRef.current.text,
              activeDraftRef.current.mentions,
            ));

      for (const block of blocks) {
        workingDoc = appendQuoteBlockToComposerDoc(workingDoc, block);
      }

      if (editor && !editor.isDestroyed) {
        editor.commands.setContent(workingDoc, { emitUpdate: true });
        const editorDom = editor.view?.dom;
        if (editorDom instanceof HTMLElement) {
          focusIfNotComposing(editorDom, { preventScroll: true });
        }
        if (!isImeComposing()) {
          editor.commands.focus('end');
        }
      } else {
        const serialized = serializeComposerDoc(workingDoc);
        // Keep activeDraftRef updated synchronously so same-tick batch dispatches never overwrite earlier quotes.
        activeDraftRef.current = {
          ...activeDraftRef.current,
          text: serialized.content,
          mentions: serialized.mentions,
          doc: workingDoc,
        };
        onDocChangeRef.current(workingDoc, serialized);
      }
    };

    const handleQuoteToChat = (event: Event) => {
      const detail = (event as CustomEvent<IncomingQuoteToChatDetail | undefined>).detail;
      if (!detail || typeof detail !== 'object') return;
      // Mark consumed so a live composer owns the event (read-only composers discard safely
      // instead of leaving stale quotes buffered for a later channel switch).
      event.preventDefault();
      if (isReadOnly || isOversightReadOnly) return;
      applyQuotesBatch([detail]);
    };

    window.addEventListener(FRIDAY_QUOTE_TO_CHAT_EVENT, handleQuoteToChat);

    // Drain any quotes dispatched while the user was on a non-chat view before switching here.
    const MAX_QUOTE_DRAIN_RAF_RETRIES = 12;
    let retryRafId: number | null = null;
    let retryFrames = 0;
    const drainPendingQuotes = () => {
      const win = window as WindowWithPendingQuotes;
      const pending = win[FRIDAY_PENDING_QUOTE_QUEUE_KEY];
      if (!Array.isArray(pending) || pending.length === 0) return;
      if (isReadOnly || isOversightReadOnly) {
        // Discard stale queued quotes when landing on a read-only channel so they never leak on later switches.
        win[FRIDAY_PENDING_QUOTE_QUEUE_KEY] = [];
        return;
      }
      const liveEditor = editorRef.current?.getEditor?.() ?? null;
      if (!liveEditor || liveEditor.isDestroyed) {
        if (retryFrames < MAX_QUOTE_DRAIN_RAF_RETRIES) {
          retryFrames += 1;
          retryRafId = window.requestAnimationFrame(drainPendingQuotes);
          return;
        }
      }
      win[FRIDAY_PENDING_QUOTE_QUEUE_KEY] = [];
      applyQuotesBatch(pending);
    };
    drainPendingQuotes();

    return () => {
      if (retryRafId !== null) {
        window.cancelAnimationFrame(retryRafId);
      }
      window.removeEventListener(FRIDAY_QUOTE_TO_CHAT_EVENT, handleQuoteToChat);
    };
  }, [activeChannel.id, editorRef, isOversightReadOnly, isReadOnly]);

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

            <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-0.5">
              <div className="flex min-w-0 items-center gap-1.5">
                {showDefaultResponderControl && (
                  <div className="relative">
                    <button
                      ref={responderTriggerRef}
                      type="button"
                      data-testid="chat-composer-default-responder-trigger"
                      data-default-responder={effectiveDefaultResponder}
                      aria-haspopup="menu"
                      aria-expanded={responderMenuOpen}
                      disabled={isOwnerOffline || isUpdatingDefaultResponder}
                      title={
                        isOwnerOffline
                          ? '节点离线，暂不可更改默认响应者'
                          : `无 @ 时默认回复：${defaultResponderDisplayLabel}`
                      }
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={handleToggleResponderMenu}
                      className="inline-flex h-7 max-w-[168px] shrink-0 items-center gap-1 border border-[var(--surface-hairline)] px-2 text-[11px] font-medium text-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] disabled:cursor-not-allowed disabled:opacity-50"
                      style={{
                        backgroundColor: responderMenuOpen
                          ? 'color-mix(in srgb, var(--gba-blue, #2563EB) 14%, transparent)'
                          : 'color-mix(in srgb, var(--surface-card) 85%, transparent)',
                      }}
                    >
                      <span className="shrink-0 text-[10px] text-muted-foreground">默认回复:</span>
                      <span className="truncate font-semibold text-foreground">
                        {isUpdatingDefaultResponder ? '保存中…' : defaultResponderDisplayLabel}
                      </span>
                      <ChevronDown
                        className={`h-3 w-3 shrink-0 text-muted-foreground transition-transform ${
                          responderMenuOpen ? 'rotate-180' : ''
                        }`}
                        aria-hidden="true"
                      />
                    </button>

                    {responderMenuOpen && (
                      <div
                        ref={responderMenuRef}
                        role="menu"
                        aria-label="选择项目群默认响应者"
                        data-testid="chat-composer-default-responder-menu"
                        data-overlay-managed="true"
                        data-escape-layer="chat-composer-default-responder-menu"
                        onMouseDown={(event) => event.preventDefault()}
                        className="friday-gba-step-enter absolute bottom-full left-0 z-[9400] mb-1.5 w-[248px] border border-[var(--surface-hairline)] bg-[var(--surface-card)] p-1.5 text-foreground shadow-[0_14px_36px_rgba(0,0,0,0.22)] [clip-path:var(--gba-cut)] dark:bg-[#161920] dark:shadow-[0_18px_46px_rgba(0,0,0,0.55)]"
                      >
                        <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                          无 @ 时的默认响应策略
                        </div>
                        {(
                          [
                            { value: 'pm', label: 'PM', desc: '未 @ 时自动由项目 PM 接单' },
                            { value: 'mentions_only', label: '仅@', desc: '仅显式 @ 提及才唤醒成员' },
                            { value: 'all', label: '全员', desc: '未 @ 时项目群所有成员响应' },
                          ] as const
                        ).map((preset) => {
                          const selected = effectiveDefaultResponder === preset.value;
                          return (
                            <button
                              key={preset.value}
                              type="button"
                              role="menuitemradio"
                              aria-checked={selected}
                              data-testid={`default-responder-option-${preset.value}`}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => handleSelectDefaultResponder(preset.value)}
                              className="flex w-full items-start justify-between gap-2 px-2 py-1.5 text-left transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
                              style={
                                selected
                                  ? {
                                      backgroundColor: 'color-mix(in srgb, var(--gba-blue, #2563EB) 14%, transparent)',
                                    }
                                  : undefined
                              }
                            >
                              <div className="min-w-0">
                                <div className="text-[12px] font-medium text-foreground">{preset.label}</div>
                                <div className="text-[10px] text-muted-foreground">{preset.desc}</div>
                              </div>
                              {selected && (
                                <Check
                                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                  style={{ color: 'var(--gba-blue, #2563EB)' }}
                                  aria-hidden="true"
                                />
                              )}
                            </button>
                          );
                        })}

                        {projectResponderAgents.length > 0 && (
                          <>
                            <div className="my-1 border-t border-[var(--surface-hairline)]" />
                            <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                              指定成员响应
                            </div>
                            <div className="max-h-40 space-y-0.5 overflow-y-auto">
                              {projectResponderAgents.map((agentOpt) => {
                                const selected = effectiveDefaultResponder === agentOpt.value;
                                return (
                                  <button
                                    key={agentOpt.value}
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={selected}
                                    disabled={agentOpt.offline}
                                    data-testid={`default-responder-option-${agentOpt.value}`}
                                    onMouseDown={(event) => event.preventDefault()}
                                    onClick={() => handleSelectDefaultResponder(agentOpt.value)}
                                    className="flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] disabled:cursor-not-allowed disabled:opacity-50"
                                    style={
                                      selected
                                        ? {
                                            backgroundColor: 'color-mix(in srgb, var(--gba-blue, #2563EB) 14%, transparent)',
                                          }
                                        : undefined
                                    }
                                  >
                                    <div className="flex min-w-0 items-center gap-1.5">
                                      <span className="truncate text-[12px] font-medium text-foreground">
                                        {agentOpt.label}
                                      </span>
                                      {agentOpt.roleLabel && (
                                        <span
                                          className="shrink-0 px-1 py-0.5 text-[9px] font-semibold leading-none [clip-path:var(--gba-cut-sm)]"
                                          style={{
                                            backgroundColor: 'color-mix(in srgb, var(--gba-gold-fill, #F0AE25) 18%, transparent)',
                                            color: 'var(--gba-gold-text, #975800)',
                                          }}
                                        >
                                          {agentOpt.roleLabel}
                                        </span>
                                      )}
                                      {agentOpt.offline && (
                                        <span className="shrink-0 text-[10px] text-muted-foreground">离线</span>
                                      )}
                                    </div>
                                    {selected && (
                                      <Check
                                        className="h-3.5 w-3.5 shrink-0"
                                        style={{ color: 'var(--gba-blue, #2563EB)' }}
                                        aria-hidden="true"
                                      />
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2">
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
        </div>
      </footer>
    </>
  );
}

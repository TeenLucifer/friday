import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import {
  AlertTriangle,
  AtSign,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerUpLeft,
  Download,
  ExternalLink,
  FileCode2,
  Image as ImageIcon,
  Info,
  Link2,
  MessageSquare,
  RefreshCw,
  Terminal,
  ZoomIn,
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';

import {
  lookupAuthoritativeAgentMeta,
  normalizeAvatarNodeId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  resolveArtifactNodeId,
  type ResolvedArtifactTarget,
} from '@/modules/group-chat/artifactRouting';
import { formatOwnerDisplayName } from '@/modules/group-chat/channelDisplay';
import {
  buildQuoteExcerpt,
  copyImageAttachmentToClipboard,
  copyTextToClipboard,
  downloadImageBlobUrl,
  readCurrentWindowSelectionText,
  type ComposerReplyQuote,
} from '@/modules/group-chat/chatContextMenuHelpers';
import {
  extractCloudCliAssetImageFilename,
  isImageArtifactPath,
  loadAuthenticatedAssetImageUrl,
  loadAuthenticatedChatImageUrl,
  loadAuthenticatedSyncBlobUrl,
} from '@/modules/group-chat/chatImageAssets';
import {
  useGroupChatOptional,
  type StartDmTarget,
} from '@/modules/group-chat/context/GroupChatContext';
import { PokeBallAvatar, PokemonAvatar, readAvatarPokemonId } from '@/modules/group-chat/GroupChatAvatar';
import '@/modules/group-chat/groupChatMarkdown.css';
import {
  buildInlineMentionPlan,
  createRehypeInlineMentionsPlugin,
  escapeStructuredMentionTokensForMarkdown,
} from '@/modules/group-chat/inlineMentionMarkdown';
import { preprocessMathMarkdown } from '@/modules/group-chat/mathMarkdown';
import {
  getPokemonAvatarById,
  getPokemonAvatarForTask,
  getPokemonEasterEggTitle,
  USER_RESERVED_POKEMON_ID,
} from '@/modules/group-chat/pokemonAvatars';
import {
  formatStructuredMentionPreview,
  hasStructuredMentionPlaceholder,
  resolveNodeMachineBadge,
  resolvePreferredStructuredMentionId,
  resolveStructuredMentionBadges,
  type ResolvedStructuredMentionBadge,
  type ResolveStructuredMentionContext,
} from '@/modules/group-chat/structuredMentions';
import type { FridayMentionAttrs } from '@/modules/group-chat/tiptap/composerDocCodec';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import {
  formatPlatformDisplayName,
  getCurrentSelfPeerId,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import {
  AppContextMenu,
  ImageLightboxModal,
  useContextMenu,
  type ContextMenuItem,
} from '@/shared/ui';
import type { GroupMessage } from '@/shared/types';

export type OpenMessageTerminalTarget = {
  taskId: string;
  nodeId: string;
  sessionId?: string | null;
  provider?: string | null;
  label?: string | null;
};

type GroupChatMessageCardProps = {
  message: GroupMessage;
  /** True when the previous message in the timeline came from the same sender within 3 minutes. */
  grouped?: boolean;
  /** Optional session label resolved from live members for owner (`_friday`) messages whose raw `senderName` is bare `星期五`. */
  ownerSessionLabel?: string | null;
  /** Optional latest member display name resolved from channel participants when authoritative agent meta is temporarily unavailable. */
  participantNameFallback?: string | null;
  /** Optional custom 1..1025 Pokémon avatar ID resolved from live members for this sender. */
  senderAvatarPokemonId?: number | null;
  /** Optional Pokémon progression level (1..100) rendered as a compact pixel `Lv.xx` badge beneath the sender's avatar. */
  senderLevel?: number | null;
  /** Optional full-network authoritative agent index (falls back to GroupChatContext when mounted inside provider). */
  agentAvatarIndex?: AgentAvatarIndex | null;
  /** Optional pre-resolved structured mention badges rendered above the bubble body. */
  resolvedMentions?: readonly ResolvedStructuredMentionBadge[];
  /** Optional lookup context for resolving structured `message.mentions` IDs when `resolvedMentions` is omitted. */
  mentionContext?: ResolveStructuredMentionContext;
  /** Optional resolver mapping a raw legacy artifact string to its authoritative node and workbench path. */
  resolveArtifact?: (
    artifactPath: string,
    messageNodeId?: string | null,
    taskId?: string | null,
  ) => ResolvedArtifactTarget;
  onOpenArtifact: (artifactPath: string, nodeId?: string) => void;
  onFocusTask?: (taskId: string, nodeId?: string) => void;
  onStartDirectMessage?: (target: StartDmTarget) => void;
  /** In DM channels, clicking an Agent's avatar or name jumps straight to that exact session's CLI terminal. */
  onOpenTerminal?: (target: OpenMessageTerminalTarget) => void;
  /** Phase 1 lightweight quote-reply callback invoked from the message context menu. */
  onQuoteMessage?: (quote: ComposerReplyQuote) => void;
  /** Programmatically inserts a structured `@` mention pill for this sender into the composer. */
  onMentionSender?: (attrs: FridayMentionAttrs) => void;
  /** True while temporarily flashing this bubble after jumping from message search. */
  highlighted?: boolean;
};

const REMARK_PLUGINS: ComponentProps<typeof ReactMarkdown>['remarkPlugins'] = [
  remarkGfm,
  remarkMath,
];
const REHYPE_PLUGINS: ComponentProps<typeof ReactMarkdown>['rehypePlugins'] = [
  [rehypeKatex, { throwOnError: false, strict: false }],
];

function isExternalMarkdownHref(href?: string): boolean {
  const trimmed = href?.trim() ?? '';
  if (!trimmed || trimmed.startsWith('#')) return false;
  return /^(?:https?:\/\/|\/\/|mailto:|tel:)/i.test(trimmed) || !trimmed.startsWith('/');
}

const MARKDOWN_COMPONENTS: ComponentProps<typeof ReactMarkdown>['components'] = {
  a: ({ href, children, ...rest }) => {
    const external = isExternalMarkdownHref(href);
    return (
      <a
        href={href}
        {...rest}
        {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      >
        {children}
      </a>
    );
  },
  table: ({ children, ...rest }) => (
    <div data-testid="group-chat-markdown-table-wrap" className="my-2 max-w-full overflow-x-auto">
      <table {...rest}>{children}</table>
    </div>
  ),
};
const COLLAPSED_CONTENT_MAX_HEIGHT_PX = 420;
const COLLAPSED_BACKGROUND_MAX_HEIGHT_PX = 220;
const OVERFLOW_TOLERANCE_PX = 6;

const GROUP_MARKDOWN_PROSE_CLASS =
  'group-chat-markdown prose prose-sm max-w-none break-words text-[13px] leading-relaxed text-foreground dark:prose-invert prose-headings:my-1.5 prose-headings:text-[13px] prose-headings:font-semibold prose-p:my-1 prose-p:text-[13px] prose-blockquote:my-1.5 prose-blockquote:border-l-border prose-blockquote:text-[13px] prose-blockquote:text-muted-foreground prose-code:rounded prose-code:bg-muted prose-code:px-1 prose-code:py-0.5 prose-code:text-xs prose-code:before:content-none prose-code:after:content-none prose-pre:my-2 prose-pre:overflow-x-auto prose-pre:text-xs prose-li:text-[13px] prose-table:text-xs';

type CollapsibleContentProps = {
  maxHeightPx: number;
  fadeFromClass: string;
  contentSignature: string;
  testId?: string;
  children: ReactNode;
};

function CollapsibleContent({
  maxHeightPx,
  fadeFromClass,
  contentSignature,
  testId,
  children,
}: CollapsibleContentProps) {
  // Tracks whether the user manually expanded an overflowing block in this card.
  const [expanded, setExpanded] = useState(false);
  // Tracks whether rendered content height exceeds maxHeightPx in the current panel width.
  const [isOverflowing, setIsOverflowing] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const element = contentRef.current;
    if (!element) return undefined;

    const measure = () => {
      const nextOverflowing = element.scrollHeight > maxHeightPx + OVERFLOW_TOLERANCE_PX;
      setIsOverflowing((prev) => (prev === nextOverflowing ? prev : nextOverflowing));
    };

    const frameId = window.requestAnimationFrame(measure);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(element);
    }

    return () => {
      window.cancelAnimationFrame(frameId);
      observer?.disconnect();
    };
  }, [contentSignature, maxHeightPx]);

  const isCollapsed = isOverflowing && !expanded;

  return (
    <div data-testid={testId} data-collapsed={isCollapsed ? 'true' : 'false'}>
      <div
        ref={contentRef}
        className={isCollapsed ? 'relative overflow-hidden' : 'relative'}
        style={isCollapsed ? { maxHeight: `${maxHeightPx}px` } : undefined}
      >
        {children}
        {isCollapsed && (
          <div
            aria-hidden="true"
            data-testid={testId ? `${testId}-fade` : undefined}
            className={`pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t ${fadeFromClass} to-transparent`}
          />
        )}
      </div>

      {isOverflowing && (
        <div className="mt-2 flex items-center justify-center border-t border-border/50 pt-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/90 px-3 py-0.5 text-[11px] font-medium text-primary shadow-sm transition-colors hover:border-primary/40 hover:bg-primary/10"
          >
            {expanded ? (
              <>
                <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                <span>收起</span>
              </>
            ) : (
              <>
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                <span>展开全文</span>
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}

function formatMessageTime(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const date = new Date(parsed);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function getArtifactBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || filePath;
}

type BubbleImageItem = {
  key: string;
  /** Content-addressed local sync blob URL (`/api/sync/blobs/<sha256>`), preferred in v3 so images work offline. */
  blobUrl?: string;
  /** Legacy Hub media store filename fallback (`api.assets.image`). */
  assetFilename?: string;
  /** True when the image originated from a remote peer node (source `openPath` is not locally openable cross-OS). */
  isRemoteOrigin?: boolean;
  /** Target path used when clicking "在标签页打开" or fallback pill (originalPath for structured images, or legacy path). */
  openPath: string;
  openNodeId?: string;
  /** Display label shown in aria-label, title, lightbox header, and fallback pill. */
  displayName: string;
};

type BubbleFileItem = {
  key: string;
  path: string;
  nodeId?: string;
  displayName: string;
};

type BubbleImageContextPayload = {
  blobUrl: string | null;
  openPath: string;
  openNodeId?: string;
  displayName: string;
};

type MessageContextMenuData =
  | {
      kind: 'bubble';
      selectedText: string;
      linkHref: string | null;
    }
  | {
      kind: 'image';
      selectedText: string;
      image: BubbleImageContextPayload;
    };

type BubbleAssetImageProps = {
  item: BubbleImageItem;
  single: boolean;
  /** Bumped on `sync_delta` (`domains.includes('blob')`) so missing/syncing blobs automatically retry. */
  blobSyncVersion?: number;
  onPreview: (payload: { src: string; openPath: string; openNodeId?: string; filename: string }) => void;
  onFallbackOpen: (openPath: string, openNodeId?: string) => void;
  onImageContextMenu?: (event: ReactMouseEvent<HTMLElement>, payload: BubbleImageContextPayload) => void;
};

function BubbleAssetImage({
  item,
  single,
  blobSyncVersion = 0,
  onPreview,
  onFallbackOpen,
  onImageContextMenu,
}: BubbleAssetImageProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const isSyncBlobImage = Boolean(item.blobUrl);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    const loadImage = async (): Promise<string | null> => {
      if (item.blobUrl) {
        const fromSyncBlob = await loadAuthenticatedSyncBlobUrl(item.blobUrl);
        if (fromSyncBlob) return fromSyncBlob;
      }
      // For remote v3 sync-blob images, the sender's local ~/.friday/assets/<filename>
      // does not exist on this peer; skip the guaranteed 404 fallback and surface retry UI.
      if (item.assetFilename && !(item.blobUrl && item.isRemoteOrigin)) {
        const fromAsset = await loadAuthenticatedAssetImageUrl(item.assetFilename);
        if (fromAsset) return fromAsset;
      }
      if (!item.blobUrl && !item.assetFilename) {
        return loadAuthenticatedChatImageUrl(item.openPath, item.openNodeId);
      }
      return null;
    };
    void loadImage().then((url) => {
      if (cancelled) return;
      if (url) {
        setBlobUrl(url);
        setFailed(false);
      } else {
        setFailed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    blobSyncVersion,
    item.assetFilename,
    item.blobUrl,
    item.isRemoteOrigin,
    item.openNodeId,
    item.openPath,
    retryCount,
  ]);

  if (failed) {
    if (isSyncBlobImage) {
      return (
        <button
          type="button"
          data-testid="group-chat-image-retry"
          title="图片同步中或暂未就绪，点击重新加载"
          onClick={() => {
            setFailed(false);
            setRetryCount((prev) => prev + 1);
          }}
          className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground shadow-sm transition-colors hover:border-primary/50 hover:bg-primary/10 hover:text-primary"
        >
          <RefreshCw className="h-3.5 w-3.5 shrink-0 text-primary/80" />
          <span className="truncate">图片同步中 · 点击重试</span>
          <span className="hidden max-w-[140px] truncate font-mono text-[10px] opacity-70 sm:inline">
            ({item.displayName})
          </span>
        </button>
      );
    }

    return (
      <button
        type="button"
        title={`在工作区打开 ${item.openPath}`}
        onClick={() => onFallbackOpen(item.openPath, item.openNodeId)}
        onContextMenu={(event) =>
          onImageContextMenu?.(event, {
            blobUrl: null,
            openPath: item.openPath,
            openNodeId: item.openNodeId,
            displayName: item.displayName,
          })
        }
        className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-background/85 px-2.5 py-1 font-mono text-[11px] text-foreground/90 shadow-sm transition-all hover:border-primary/50 hover:bg-primary/10 hover:text-primary"
      >
        <ImageIcon className="h-3.5 w-3.5 shrink-0 text-primary/80" />
        <span className="truncate">{item.displayName}</span>
      </button>
    );
  }

  if (!blobUrl) {
    return (
      <div
        data-testid="group-chat-image-loading"
        className={
          isSyncBlobImage
            ? 'inline-flex items-center gap-2 rounded-lg border border-border/50 bg-muted/50 px-3 py-2 text-xs text-muted-foreground'
            : single
              ? 'h-36 w-48 animate-pulse rounded-lg bg-muted/60'
              : 'h-28 w-28 animate-pulse rounded-lg bg-muted/60'
        }
      >
        {isSyncBlobImage && (
          <>
            <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-primary/70" />
            <span>图片同步中…</span>
          </>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      data-testid="group-chat-image-thumb"
      aria-label={`预览图片 ${item.displayName}`}
      title={`点击查看大图 (${item.displayName})`}
      onClick={() =>
        onPreview({
          src: blobUrl,
          openPath: item.openPath,
          openNodeId: item.openNodeId,
          filename: item.displayName,
        })
      }
      onContextMenu={(event) =>
        onImageContextMenu?.(event, {
          blobUrl,
          openPath: item.openPath,
          openNodeId: item.openNodeId,
          displayName: item.displayName,
        })
      }
      className={
        single
          ? 'group relative block w-fit max-w-full min-w-0 overflow-hidden rounded-lg border border-border/55 bg-background/70 shadow-sm transition-all hover:border-primary/50 hover:shadow-md'
          : 'group relative block shrink-0 overflow-hidden rounded-lg border border-border/55 bg-background/70 shadow-sm transition-all hover:border-primary/50 hover:shadow-md'
      }
    >
      <img
        src={blobUrl}
        alt={item.displayName}
        loading="lazy"
        decoding="async"
        className={
          single
            ? 'block max-h-64 max-w-full w-auto h-auto rounded-lg object-contain transition-transform duration-150 group-hover:scale-[1.01]'
            : 'h-20 w-20 object-cover transition-transform duration-150 group-hover:scale-[1.03] sm:h-28 sm:w-28 md:h-32 md:w-32'
        }
      />
    </button>
  );
}

/** Rendered by GroupChatPanel as decluttered Feishu/Linear-style chat bubbles with Pokémon & Poké Ball avatars. */
export const GroupChatMessageCard = memo(function GroupChatMessageCard({
  message,
  grouped = false,
  ownerSessionLabel = null,
  participantNameFallback = null,
  senderAvatarPokemonId = null,
  senderLevel = null,
  agentAvatarIndex,
  resolvedMentions,
  mentionContext,
  resolveArtifact,
  onOpenArtifact,
  onFocusTask,
  onStartDirectMessage,
  onOpenTerminal,
  onQuoteMessage,
  onMentionSender,
  highlighted = false,
}: GroupChatMessageCardProps) {
  const { nodes, selfPeerId, isNodeOffline: contextIsNodeOffline } = useNodes();
  const groupChatContext = useGroupChatOptional();
  const effectiveAgentAvatarIndex = agentAvatarIndex ?? groupChatContext?.agentAvatarIndex ?? null;
  const blobSyncVersion = groupChatContext?.blobSyncVersion ?? 0;
  const isOwner = message.senderType === 'owner';
  const isUser = message.senderType === 'user';
  const isSystem = message.senderType === 'system' || message.kind === 'system_fallback';
  const isReport = message.kind === 'report';
  const timeLabel = formatMessageTime(message.createdAt);

  const dmTaskId = isOwner ? '_friday' : message.taskId?.trim() || null;
  const targetNodeId = normalizePeerId(message.nodeId, selfPeerId);
  const messageAgentId = message.agentId?.trim() || null;
  const authoritativeAgentMeta = !isUser && !isSystem
    ? lookupAuthoritativeAgentMeta(
        {
          nodeId: targetNodeId,
          agentId: messageAgentId,
          taskId: isOwner ? '_friday' : message.taskId,
          sessionId: message.sessionId,
        },
        effectiveAgentAvatarIndex,
      )
    : null;
  const authoritativeName = authoritativeAgentMeta?.name?.trim() || null;
  const cleanParticipantName = participantNameFallback?.trim() || null;
  const rawSenderName = message.senderName?.trim() || '';
  const cleanOwnerSession = ownerSessionLabel?.trim() || '';
  const hydratedOwnerParticipantName =
    isOwner && cleanParticipantName && cleanParticipantName !== '_friday' && cleanParticipantName !== '星期五'
      ? cleanParticipantName
      : null;
  const senderDisplayName = isOwner
    ? authoritativeName
      || hydratedOwnerParticipantName
      || (rawSenderName && rawSenderName !== '星期五'
        ? (/^星期五\s*[·-]/.test(rawSenderName) ? formatOwnerDisplayName(rawSenderName) : rawSenderName)
        : formatOwnerDisplayName(cleanOwnerSession))
    : authoritativeName || cleanParticipantName || message.senderName;
  const resolvedAvatarPokemonId =
    senderAvatarPokemonId
    ?? authoritativeAgentMeta?.avatarPokemonId
    ?? readAvatarPokemonId(message as GroupMessage & { avatarPokemonId?: number | null });
  const resolvedSenderPokemonId = isUser
    ? USER_RESERVED_POKEMON_ID
    : isSystem
      ? null
      : (
          getPokemonAvatarById(resolvedAvatarPokemonId)?.id
          ?? getPokemonAvatarForTask(
            isOwner ? '_friday' : message.taskId,
            targetNodeId,
            senderDisplayName || message.taskTitle,
            message.sessionId,
          ).id
        );
  const senderEasterEggTitle = getPokemonEasterEggTitle(resolvedSenderPokemonId);
  const resolvedSenderLevel = (() => {
    if (isUser || isSystem) return null;
    const candidate = senderLevel ?? authoritativeAgentMeta?.level ?? null;
    return typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 1 && candidate <= 100
      ? candidate
      : null;
  })();
  const isMaxSenderLevel =
    resolvedSenderLevel === 100 || Boolean(authoritativeAgentMeta?.isMaxLevel);

  const fallbackUserDisplayName = (() => {
    const pick = (raw?: string | null): string | null => {
      const trimmed = raw?.trim();
      return trimmed && trimmed !== '我' && trimmed !== '你' ? trimmed : null;
    };
    const fromActive = pick(
      groupChatContext?.activeChannel?.participants.find((p) => p.kind === 'user')?.label,
    );
    if (fromActive) return fromActive;
    if (groupChatContext?.channels) {
      for (const ch of groupChatContext.channels) {
        const fromChannel = pick(ch.participants.find((p) => p.kind === 'user')?.label);
        if (fromChannel) return fromChannel;
      }
    }
    return null;
  })();

  const activeChannelParticipants = groupChatContext?.activeChannel?.participants;
  const contextMembers = groupChatContext?.members;
  const contextMemberNodes = groupChatContext?.memberNodes;

  const effectiveMentionContext = useMemo<ResolveStructuredMentionContext>(
    () =>
      mentionContext
        ? {
            ...mentionContext,
            participants: mentionContext.participants ?? activeChannelParticipants,
            userDisplayName: mentionContext.userDisplayName ?? fallbackUserDisplayName,
            sourceNodeId: mentionContext.sourceNodeId ?? message.nodeId,
          }
        : {
            members: contextMembers,
            participants: activeChannelParticipants,
            agentAvatarIndex: effectiveAgentAvatarIndex,
            nodes: contextMemberNodes,
            userDisplayName: fallbackUserDisplayName,
            sourceNodeId: message.nodeId,
          },
    [
      activeChannelParticipants,
      contextMemberNodes,
      contextMembers,
      effectiveAgentAvatarIndex,
      fallbackUserDisplayName,
      mentionContext,
      message.nodeId,
    ],
  );
  const mentionBadges = useMemo(
    () => resolvedMentions ?? resolveStructuredMentionBadges(message.mentions, effectiveMentionContext),
    [effectiveMentionContext, message.mentions, resolvedMentions],
  );
  const ownerMachineBadge = isOwner && isRemoteNode(targetNodeId, selfPeerId)
    ? resolveNodeMachineBadge(targetNodeId, message.nodeName, effectiveMentionContext.nodes)
    : null;

  const isPureImageMessageCheck = !isReport && (
    (Array.isArray(message.attachments) && message.attachments.some((a) => a.kind === 'image'))
    || message.artifacts.some((artifact) => isImageArtifactPath(artifact))
  ) && message.content.trim() === '[图片]';
  const markdownTargetForMentions = isPureImageMessageCheck
    ? ''
    : isReport
      ? (message.conclusion ?? '')
      : message.content;

  const inlineMentionPlan = useMemo(
    () => buildInlineMentionPlan(markdownTargetForMentions, mentionBadges, effectiveMentionContext),
    [effectiveMentionContext, markdownTargetForMentions, mentionBadges],
  );
  const { fallbackBadges } = inlineMentionPlan;
  const shouldApplyInlineMentions =
    mentionBadges.length > 0 || hasStructuredMentionPlaceholder(markdownTargetForMentions);

  const bodyRehypePlugins = useMemo(
    () =>
      shouldApplyInlineMentions
        ? [
            ...(REHYPE_PLUGINS ?? []),
            createRehypeInlineMentionsPlugin(mentionBadges, isUser, effectiveMentionContext),
          ]
        : REHYPE_PLUGINS,
    [effectiveMentionContext, isUser, mentionBadges, shouldApplyInlineMentions],
  );

  const renderStructuredMentionStrip = () => {
    if (fallbackBadges.length === 0) return null;
    return (
      <div
        data-testid={`group-message-mentions-${message.msgUid}`}
        className="mb-1.5 flex flex-wrap items-center gap-1"
      >
        {fallbackBadges.map((badge) => (
          <span
            key={badge.id}
            data-testid={`group-message-mention-badge-${badge.id}`}
            data-mention-id={badge.id}
            className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-none ${
              badge.isAll
                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : badge.isUser || isUser
                  ? 'bg-primary/20 text-primary'
                  : 'bg-primary/10 text-primary'
            }`}
          >
            <span>@{badge.displayName}</span>
            {badge.nodeTag && (
              <span className="font-pixel text-[8px] opacity-80">
                · {badge.nodeTag}
              </span>
            )}
          </span>
        ))}
      </div>
    );
  };

  // Active lightbox image preview opened when clicking an in-bubble image thumbnail.
  const [lightboxImage, setLightboxImage] = useState<{
    src: string;
    filename: string;
  } | null>(null);
  const contextMenu = useContextMenu<MessageContextMenuData>();

  const assetImages: BubbleImageItem[] = [];
  const fileArtifacts: BubbleFileItem[] = [];
  const structuredAttachments = Array.isArray(message.attachments) ? message.attachments : [];

  if (structuredAttachments.length > 0) {
    // Prefer content-addressed local sync blobs (`/api/sync/blobs/<sha256>`) so images work offline.
    structuredAttachments.forEach((attachment, index) => {
      if (attachment.kind === 'image') {
        const displayName = attachment.name?.trim() || attachment.filename;
        const resolvedBlobUrl =
          attachment.blobUrl?.trim()
          || (attachment.sha256?.trim()
            ? (typeof api.sync?.getBlobUrl === 'function'
                ? api.sync.getBlobUrl(attachment.sha256.trim())
                : `/api/sync/blobs/${encodeURIComponent(attachment.sha256.trim())}`)
            : undefined);
        const openPath = attachment.originalPath?.trim() || `~/.friday/assets/${attachment.filename}`;
        const openNodeId = attachment.originalPath?.trim()
          ? normalizePeerId(attachment.nodeId, selfPeerId)
          : getCurrentSelfPeerId();
        const isRemoteOrigin = isRemoteNode(
          normalizePeerId(attachment.nodeId ?? message.nodeId, selfPeerId),
          selfPeerId,
        );
        assetImages.push({
          key: `att-img:${index}:${attachment.sha256 || attachment.filename}`,
          blobUrl: resolvedBlobUrl,
          assetFilename: attachment.filename,
          isRemoteOrigin,
          openPath,
          openNodeId,
          displayName,
        });
      } else {
        const displayName = attachment.name?.trim() || getArtifactBasename(attachment.path);
        fileArtifacts.push({
          key: `att-file:${index}:${attachment.nodeId}:${attachment.path}`,
          path: attachment.path,
          nodeId: attachment.nodeId,
          displayName,
        });
      }
    });
  } else {
    // Legacy compatibility fallback for historical messages without `message.attachments`.
    for (const artifact of message.artifacts) {
      const resolved = resolveArtifact
        ? resolveArtifact(artifact, message.nodeId, message.taskId)
        : { path: artifact, nodeId: resolveArtifactNodeId(artifact, message.nodeId, nodes) };
      if (isImageArtifactPath(resolved.path)) {
        const displayName = extractCloudCliAssetImageFilename(resolved.path) ?? getArtifactBasename(resolved.path);
        assetImages.push({
          key: `legacy-img:${resolved.nodeId}::${artifact}`,
          isRemoteOrigin: isRemoteNode(normalizePeerId(resolved.nodeId, selfPeerId), selfPeerId),
          openPath: resolved.path,
          openNodeId: resolved.nodeId,
          displayName,
        });
      } else {
        fileArtifacts.push({
          key: `legacy-file:${resolved.nodeId}::${artifact}`,
          path: resolved.path,
          nodeId: resolved.nodeId,
          displayName: getArtifactBasename(resolved.path),
        });
      }
    }
  }
  const isPureImageMessage = !isReport && assetImages.length > 0 && message.content.trim() === '[图片]';

  const isRemoteSender = isRemoteNode(normalizeAvatarNodeId(targetNodeId), selfPeerId);
  const matchedSenderNode = nodes.find(
    (node) => normalizePeerId(node.id, selfPeerId) === normalizeAvatarNodeId(targetNodeId),
  );
  const compactRemoteLabel = (() => {
    if (matchedSenderNode?.platform) {
      return formatPlatformDisplayName(matchedSenderNode.platform, isRemoteSender);
    }
    const rawNodeName = message.nodeName?.trim() || '';
    const probe = `${rawNodeName} ${targetNodeId || ''}`;
    if (/mac|darwin|macbook|imac/i.test(probe)) {
      return 'Mac';
    }
    if (/(?:^|[^a-z])win(?:dows)?|\b(?:desktop|laptop)-[a-z0-9-]+/i.test(probe)) {
      return 'Win';
    }
    if (/linux|ubuntu|debian|centos|arch|fedora|wsl|小新/i.test(probe)) {
      return 'Linux';
    }
    return rawNodeName || targetNodeId;
  })();
  const sourceParts = authoritativeName
    ? (isRemoteSender ? [compactRemoteLabel] : [])
    : [
        message.nodeName || (!isLocalNode(message.nodeId, selfPeerId) ? message.nodeId : '本机'),
        message.taskTitle && message.taskTitle !== senderDisplayName ? message.taskTitle : null,
      ].filter(Boolean);
  const sourceLabel = sourceParts.join(' · ');

  const resolvedUserSenderName =
    rawSenderName && rawSenderName !== '我'
      ? rawSenderName
      : cleanParticipantName || fallbackUserDisplayName || rawSenderName || '我';
  const quoteSenderName = isUser ? resolvedUserSenderName : senderDisplayName;
  const fullCopyMarkdown = isReport
    ? [message.background?.trim(), message.conclusion?.trim()].filter(Boolean).join('\n\n') || message.content
    : message.content;
  const resolvedSenderAgentId = messageAgentId || authoritativeAgentMeta?.id?.trim() || null;
  const normalizedTargetNodeId = normalizePeerId(targetNodeId, selfPeerId);
  const senderMentionId = !isUser && !isSystem && (resolvedSenderAgentId || dmTaskId || message.sessionId)
    ? resolvePreferredStructuredMentionId({
        nodeId: normalizedTargetNodeId,
        taskId: dmTaskId || resolvedSenderAgentId || '',
        agentId: resolvedSenderAgentId,
        sessionId: message.sessionId,
        authMeta: authoritativeAgentMeta,
      })
    : null;
  const senderNodeTag = resolveNodeMachineBadge(
    normalizedTargetNodeId,
    message.nodeName,
    effectiveMentionContext.nodes,
  );

  const handleBubbleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    const targetEl = event.target instanceof Element ? event.target : null;
    const anchorEl = targetEl?.closest?.('a[href]') as HTMLAnchorElement | null;
    const rawHref = anchorEl?.getAttribute('href')?.trim() || '';
    const linkHref = rawHref && !rawHref.startsWith('#') ? (rawHref || anchorEl?.href?.trim() || null) : null;
    // Snapshot the active window selection immediately on contextmenu so menu focus/click never loses it.
    contextMenu.open(event, {
      kind: 'bubble',
      selectedText: readCurrentWindowSelectionText(),
      linkHref,
    });
  };

  const handleImageContextMenu = (
    event: ReactMouseEvent<HTMLElement>,
    image: BubbleImageContextPayload,
  ) => {
    contextMenu.open(event, {
      kind: 'image',
      selectedText: readCurrentWindowSelectionText(),
      image,
    });
  };

  const handleTriggerQuoteReply = () => {
    if (!onQuoteMessage || isSystem) return;
    const excerpt = buildQuoteExcerpt(message.content, {
      isReport,
      conclusion: message.conclusion,
      background: message.background,
      hasImages: assetImages.length > 0,
      mentionContext: effectiveMentionContext,
    });
    onQuoteMessage({
      msgUid: message.msgUid,
      senderName: quoteSenderName || '成员',
      excerpt,
    });
  };

  const contextMenuItems = useMemo<ContextMenuItem[]>(() => {
    const data = contextMenu.state?.data;
    if (!data) return [];

    if (data.kind === 'image') {
      const { image } = data;
      const items: ContextMenuItem[] = [
        {
          id: 'preview-image',
          label: '预览大图',
          icon: <ZoomIn className="h-3.5 w-3.5" />,
          disabled: !image.blobUrl,
          onSelect: () => {
            if (image.blobUrl) {
              setLightboxImage({ src: image.blobUrl, filename: image.displayName });
            }
          },
        },
        {
          id: 'copy-image',
          label: '复制图片',
          icon: <ImageIcon className="h-3.5 w-3.5" />,
          onSelect: () => {
            void copyImageAttachmentToClipboard({
              blobUrl: image.blobUrl ?? '',
              fallbackText: image.openPath || image.displayName,
            });
          },
        },
        {
          id: 'download-image',
          label: '下载原图',
          icon: <Download className="h-3.5 w-3.5" />,
          disabled: !image.blobUrl,
          onSelect: () => {
            if (image.blobUrl) {
              downloadImageBlobUrl(image.blobUrl, image.displayName);
            }
          },
        },
        { type: 'separator', id: 'sep-image-message' },
        {
          id: 'copy-full',
          label: '复制全文',
          icon: <Copy className="h-3.5 w-3.5" />,
          onSelect: () => {
            void copyTextToClipboard(fullCopyMarkdown);
          },
        },
      ];
      if (onQuoteMessage && !isSystem) {
        items.push({
          id: 'quote-reply',
          label: '引用回复',
          icon: <CornerUpLeft className="h-3.5 w-3.5" />,
          onSelect: handleTriggerQuoteReply,
        });
      }
      return items;
    }

    const items: ContextMenuItem[] = [];
    if (data.selectedText) {
      items.push({
        id: 'copy-selection',
        label: '复制选中文本',
        icon: <Copy className="h-3.5 w-3.5" />,
        onSelect: () => {
          void copyTextToClipboard(data.selectedText);
        },
      });
    }
    if (data.linkHref) {
      const targetHref = data.linkHref;
      items.push(
        {
          id: 'open-link-new-tab',
          label: '新标签页打开链接',
          icon: <ExternalLink className="h-3.5 w-3.5" />,
          onSelect: () => {
            if (typeof window !== 'undefined' && typeof window.open === 'function') {
              window.open(targetHref, '_blank', 'noopener,noreferrer');
            }
          },
        },
        {
          id: 'copy-link-url',
          label: '复制链接地址',
          icon: <Link2 className="h-3.5 w-3.5" />,
          onSelect: () => {
            void copyTextToClipboard(targetHref);
          },
        },
        { type: 'separator', id: 'sep-link-actions' },
      );
    }
    items.push({
      id: 'copy-full',
      label: '复制全文',
      icon: <Copy className="h-3.5 w-3.5" />,
      onSelect: () => {
        void copyTextToClipboard(fullCopyMarkdown);
      },
    });
    if (onQuoteMessage && !isSystem) {
      items.push({
        id: 'quote-reply',
        label: '引用回复',
        icon: <CornerUpLeft className="h-3.5 w-3.5" />,
        onSelect: handleTriggerQuoteReply,
      });
    }

    if (!isUser && !isSystem) {
      const senderItems: ContextMenuItem[] = [];
      if (onMentionSender && senderMentionId) {
        senderItems.push({
          id: 'mention-sender',
          label: '@提及发送者',
          icon: <AtSign className="h-3.5 w-3.5" />,
          onSelect: () => {
            onMentionSender({
              id: senderMentionId,
              label: senderDisplayName || dmTaskId || senderMentionId,
              nodeTag: senderNodeTag,
              nodeId: normalizedTargetNodeId,
              taskId: dmTaskId || '',
              sessionId: message.sessionId ?? null,
              avatarPokemonId: resolvedSenderPokemonId,
              isOwner,
              isAll: false,
            });
          },
        });
      }
      if (onStartDirectMessage && (dmTaskId || resolvedSenderAgentId)) {
        senderItems.push({
          id: 'dm-sender',
          label: '私聊发送者',
          icon: <MessageSquare className="h-3.5 w-3.5" />,
          onSelect: () => {
            onStartDirectMessage({
              ...(resolvedSenderAgentId
                ? {
                    toAgentId: resolvedSenderAgentId,
                    toMemberId: `agent:${normalizedTargetNodeId}:${resolvedSenderAgentId}`,
                  }
                : {}),
              ...(dmTaskId ? { toTaskId: dmTaskId } : {}),
              toNodeId: normalizedTargetNodeId,
              ...(message.sessionId ? { toSessionId: message.sessionId } : {}),
            });
          },
        });
      }
      if (onOpenTerminal && dmTaskId) {
        const isSenderNodeOffline =
          isRemoteNode(normalizedTargetNodeId, selfPeerId)
          && (
            Boolean(contextIsNodeOffline?.(normalizedTargetNodeId))
            || nodes.some(
              (n) =>
                normalizePeerId(n.id, selfPeerId) === normalizedTargetNodeId
                && !n.isLocal
                && n.status !== 'online',
            )
            || Boolean(
              mentionContext?.nodes?.some(
                (n) =>
                  normalizePeerId(n.nodeId, selfPeerId) === normalizedTargetNodeId
                  && !n.isLocal
                  && n.reachable === false,
              ),
            )
          );
        senderItems.push({
          id: 'open-terminal',
          label: isSenderNodeOffline ? '打开该员工终端（节点离线）' : '打开该员工终端',
          icon: <Terminal className="h-3.5 w-3.5" />,
          disabled: isSenderNodeOffline,
          onSelect: () => {
            if (isSenderNodeOffline) return;
            onOpenTerminal({
              taskId: dmTaskId,
              nodeId: targetNodeId,
              sessionId: message.sessionId ?? null,
              provider: message.provider ?? null,
              label: senderDisplayName || message.taskTitle || dmTaskId,
            });
          },
        });
      }
      if (senderItems.length > 0) {
        items.push({ type: 'separator', id: 'sep-sender-actions' }, ...senderItems);
      }
    }

    return items;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    contextIsNodeOffline,
    contextMenu.state,
    dmTaskId,
    fullCopyMarkdown,
    isOwner,
    isSystem,
    isUser,
    mentionContext?.nodes,
    message.msgUid,
    message.provider,
    message.sessionId,
    message.taskTitle,
    nodes,
    normalizedTargetNodeId,
    onMentionSender,
    onOpenTerminal,
    onQuoteMessage,
    onStartDirectMessage,
    quoteSenderName,
    resolvedSenderAgentId,
    resolvedSenderPokemonId,
    selfPeerId,
    senderDisplayName,
    senderMentionId,
    senderNodeTag,
    targetNodeId,
  ]);

  const contextMenuPortal = (
    <AppContextMenu
      anchor={contextMenu.state?.anchor ?? null}
      items={contextMenuItems}
      onClose={contextMenu.close}
      ariaLabel="消息操作菜单"
      testId={`group-message-context-menu-${message.msgUid}`}
    />
  );

  const renderArtifacts = (withTopBorder: boolean) => {
    if (assetImages.length === 0 && fileArtifacts.length === 0) return null;
    const singleImage = assetImages.length === 1;

    return (
      <>
        {assetImages.length > 0 && (
          <div
            data-testid="group-chat-image-grid"
            className={`${
              isPureImageMessage ? '' : 'mt-2'
            } ${singleImage ? 'flex max-w-[320px] min-w-0' : 'flex flex-wrap gap-1.5'}`}
          >
            {assetImages.map((item) => (
              <BubbleAssetImage
                key={item.key}
                item={item}
                single={singleImage}
                blobSyncVersion={blobSyncVersion}
                onPreview={({ src, filename }) => setLightboxImage({ src, filename })}
                onFallbackOpen={(path, targetNodeId) => onOpenArtifact(path, targetNodeId)}
                onImageContextMenu={handleImageContextMenu}
              />
            ))}
          </div>
        )}

        {fileArtifacts.length > 0 && (
          <div
            className={
              withTopBorder || assetImages.length > 0
                ? 'mt-2 flex flex-wrap gap-1.5 border-t border-border/35 pt-2'
                : 'mt-2 flex flex-wrap gap-1.5 pt-0.5'
            }
          >
            {fileArtifacts.map(({ path, nodeId, displayName, key }) => {
              const isImg = isImageArtifactPath(path);
              return (
                <button
                  key={key}
                  type="button"
                  title={`在工作区打开 ${path}`}
                  onClick={() => onOpenArtifact(path, nodeId)}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-background/85 px-2.5 py-1 font-mono text-[11px] text-foreground/90 shadow-sm transition-all hover:border-primary/50 hover:bg-primary/10 hover:text-primary"
                >
                  {isImg ? (
                    <ImageIcon className="h-3.5 w-3.5 shrink-0 text-primary/80" />
                  ) : (
                    <FileCode2 className="h-3.5 w-3.5 shrink-0 text-primary/80" />
                  )}
                  <span className="truncate">{displayName}</span>
                </button>
              );
            })}
          </div>
        )}

        {lightboxImage && (
          <ImageLightboxModal
            src={lightboxImage.src}
            filename={lightboxImage.filename}
            onClose={() => setLightboxImage(null)}
          />
        )}
      </>
    );
  };

  // 1. System notice: lightweight centered gray pill for join/leave/lifecycle notices, full card for fallback/alert notices.
  if (isSystem) {
    const isAlert = Boolean(message.needsUserAttention);
    const hasRichExtras =
      assetImages.length > 0
      || fileArtifacts.length > 0
      || Boolean(message.background?.trim());
    const isCompactSystemNotice =
      !isAlert
      && message.kind !== 'system_fallback'
      && !hasRichExtras;

    if (isCompactSystemNotice) {
      return (
        <article
          data-testid={`group-message-${message.msgUid}`}
          data-sender-type={message.senderType}
          data-message-kind={message.kind}
          data-bubble-align="center"
          data-system-compact="true"
          data-grouped="false"
          className="flex w-full justify-center py-0.5"
        >
          <div className="inline-flex max-w-[85%] items-center gap-1.5 rounded-full bg-muted/55 px-3 py-0.5 text-[11px] leading-snug text-muted-foreground">
            <span className="break-words text-center">
              {formatStructuredMentionPreview(message.content, effectiveMentionContext)}
            </span>
            {timeLabel && (
              <time
                className="font-pixel shrink-0 text-[9px] text-muted-foreground/65"
                dateTime={message.createdAt}
              >
                {timeLabel}
              </time>
            )}
          </div>
        </article>
      );
    }

    return (
      <article
        data-testid={`group-message-${message.msgUid}`}
        data-msg-uid={message.msgUid}
        data-highlighted={highlighted ? 'true' : undefined}
        data-sender-type={message.senderType}
        data-message-kind={message.kind}
        data-bubble-align="center"
        data-grouped="false"
        className={`flex w-full justify-center py-0.5 ${
          highlighted ? 'rounded-xl bg-amber-500/12 ring-2 ring-amber-400/75 transition-all' : ''
        }`}
      >
        <div
          data-testid={`group-message-bubble-${message.msgUid}`}
          onContextMenu={handleBubbleContextMenu}
          className={`w-fit max-w-[80%] border text-xs transition-colors ${
            isAlert
              ? 'rounded-lg border-destructive/40 bg-destructive/10 px-4 py-2.5 shadow-sm'
              : 'rounded-lg border-border/60 bg-muted/45 px-3.5 py-1.5'
          }`}
        >
          <header className="mb-1 flex flex-wrap items-center justify-center gap-1.5 text-[11px]">
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                isAlert ? 'text-destructive' : 'text-muted-foreground'
              }`}
            >
              {isAlert ? (
                <AlertTriangle className="h-3 w-3 shrink-0" />
              ) : (
                <Info className="h-3 w-3 shrink-0" />
              )}
              <span>系统提示</span>
            </span>

            {sourceLabel && (
              <button
                type="button"
                disabled={!message.taskId || !onFocusTask}
                onClick={() => {
                  if (message.taskId && onFocusTask) {
                    onFocusTask(message.taskId, message.nodeId);
                  }
                }}
                className="truncate text-[11px] text-muted-foreground/85 transition-colors hover:text-primary disabled:cursor-default disabled:hover:text-muted-foreground/85"
              >
                · {sourceLabel}
              </button>
            )}

            {timeLabel && (
              <time className="font-pixel text-[9px] text-muted-foreground/75" dateTime={message.createdAt}>
                {timeLabel}
              </time>
            )}
          </header>

          <CollapsibleContent
            key={`content:${message.msgUid}`}
            maxHeightPx={COLLAPSED_CONTENT_MAX_HEIGHT_PX}
            fadeFromClass={isAlert ? 'from-destructive/10 via-destructive/5' : 'from-muted via-muted/80'}
            contentSignature={message.content}
            testId="group-message-body"
          >
            <div className={`${GROUP_MARKDOWN_PROSE_CLASS} text-center`}>
              <ReactMarkdown
                remarkPlugins={REMARK_PLUGINS}
                rehypePlugins={REHYPE_PLUGINS}
                components={MARKDOWN_COMPONENTS}
              >
                {preprocessMathMarkdown(message.content)}
              </ReactMarkdown>
            </div>
          </CollapsibleContent>

          {renderArtifacts(true)}
        </div>
        {contextMenuPortal}
      </article>
    );
  }

  // 2. User-authored message: right-aligned primary bubble + right Poké Ball trainer avatar.
  if (isUser) {
    return (
      <article
        data-testid={`group-message-${message.msgUid}`}
        data-msg-uid={message.msgUid}
        data-highlighted={highlighted ? 'true' : undefined}
        data-sender-type={message.senderType}
        data-message-kind={message.kind}
        data-bubble-align="right"
        data-grouped={grouped ? 'true' : 'false'}
        className={`flex w-full flex-col items-end gap-1 sm:flex-row sm:items-start sm:justify-end sm:gap-2.5 ${grouped ? '-mt-2' : ''} ${
          highlighted ? 'rounded-xl bg-amber-500/12 p-1 ring-2 ring-amber-400/75 transition-all' : ''
        }`}
      >
        {grouped ? (
          <span aria-hidden="true" className="hidden h-8 w-8 shrink-0 sm:order-2 sm:inline-block" />
        ) : (
          <PokeBallAvatar size="lg" className="mt-0.5 hidden sm:order-2 sm:inline-flex" />
        )}

        <div className="flex w-full max-w-[94%] min-w-0 flex-col items-end sm:order-1 sm:w-auto sm:max-w-[min(74%,640px)]">
          {!grouped && (
            <header className="mb-1 flex items-center justify-end gap-1.5 px-1 sm:gap-2">
              {timeLabel && (
                <time className="font-pixel text-[9px] text-muted-foreground/80" dateTime={message.createdAt}>
                  {timeLabel}
                </time>
              )}
              {senderEasterEggTitle && (
                <span
                  data-testid={`pokemon-easter-egg-badge-${message.msgUid}`}
                  className="shrink-0 rounded-sm border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300"
                >
                  {senderEasterEggTitle}
                </span>
              )}
              <span className="text-xs font-medium text-foreground/85">
                {rawSenderName && rawSenderName !== '我'
                  ? rawSenderName
                  : cleanParticipantName || rawSenderName || '我'}
              </span>
              <PokeBallAvatar size="xs" className="sm:hidden" />
            </header>
          )}

          <div
            data-testid={`group-message-bubble-${message.msgUid}`}
            onContextMenu={handleBubbleContextMenu}
            className="w-fit max-w-full min-w-0 rounded-lg rounded-tr-sm border border-primary/25 bg-primary/15 px-3.5 py-2 text-[13px] shadow-sm transition-colors"
          >
            {renderStructuredMentionStrip()}
            {!isPureImageMessage && (
              <CollapsibleContent
                key={`content:${message.msgUid}`}
                maxHeightPx={COLLAPSED_CONTENT_MAX_HEIGHT_PX}
                fadeFromClass="from-background via-background/85"
                contentSignature={message.content}
                testId="group-message-body"
              >
                <div className={GROUP_MARKDOWN_PROSE_CLASS}>
                  <ReactMarkdown
                    remarkPlugins={REMARK_PLUGINS}
                    rehypePlugins={bodyRehypePlugins as never}
                    components={MARKDOWN_COMPONENTS}
                  >
                    {escapeStructuredMentionTokensForMarkdown(preprocessMathMarkdown(message.content))}
                  </ReactMarkdown>
                </div>
              </CollapsibleContent>
            )}

            {renderArtifacts(!isPureImageMessage)}
          </div>
        </div>
        {contextMenuPortal}
      </article>
    );
  }

  // 3. Owner (_friday) & Agent member messages: left-aligned Pokémon avatar + clean bubble.
  const hasRichBlock = isReport
    || message.content.includes('```')
    || message.content.includes('\n|')
    || message.content.includes('$$')
    || message.content.includes('\\[');
  const columnWidthClass = hasRichBlock
    ? 'w-full sm:w-auto sm:max-w-[min(88%,780px)]'
    : 'w-full sm:w-auto sm:max-w-[min(78%,680px)]';
  const bubbleSurfaceClass = isOwner
    ? 'border-border/70 border-l-2 border-l-primary/70 bg-card'
    : 'border-border/60 bg-card';
  const canOpenTerminal = Boolean(onOpenTerminal && dmTaskId);
  const canStartDm = Boolean(!canOpenTerminal && onStartDirectMessage && dmTaskId);
  const handleAvatarOrSenderClick = () => {
    if (!dmTaskId) return;
    if (onOpenTerminal) {
      onOpenTerminal({
        taskId: dmTaskId,
        nodeId: targetNodeId,
        sessionId: message.sessionId ?? null,
        provider: message.provider ?? null,
        label: senderDisplayName || message.taskTitle || dmTaskId,
      });
      return;
    }
    if (onStartDirectMessage) {
      onStartDirectMessage({
        toTaskId: dmTaskId,
        toNodeId: targetNodeId,
        ...(message.sessionId ? { toSessionId: message.sessionId } : {}),
      });
    }
  };
  const isActionableSender = canOpenTerminal || canStartDm;
  const senderActionTitle = canOpenTerminal ? '打开终端 CLI' : '点击发起单聊';
  const avatarActionAriaLabel = canOpenTerminal
    ? `打开 ${senderDisplayName} 终端 CLI`
    : `与 ${senderDisplayName} 发起单聊`;
  const avatarActionTestId = canOpenTerminal
    ? `group-message-avatar-terminal-${message.msgUid}`
    : `group-message-avatar-dm-${message.msgUid}`;
  const senderActionTestId = canOpenTerminal
    ? `group-message-sender-terminal-${message.msgUid}`
    : `group-message-sender-dm-${message.msgUid}`;

  return (
    <article
      data-testid={`group-message-${message.msgUid}`}
      data-msg-uid={message.msgUid}
      data-highlighted={highlighted ? 'true' : undefined}
      data-sender-type={message.senderType}
      data-message-kind={message.kind}
      data-bubble-align="left"
      data-grouped={grouped ? 'true' : 'false'}
      data-mobile-fullwidth="true"
      className={`flex w-full flex-col items-start gap-1 sm:flex-row sm:items-start sm:justify-start sm:gap-2.5 ${grouped ? '-mt-2' : ''} ${
        highlighted ? 'rounded-xl bg-amber-500/12 p-1 ring-2 ring-amber-400/75 transition-all' : ''
      }`}
    >
      {grouped ? (
        <span aria-hidden="true" className="hidden h-8 w-8 shrink-0 sm:inline-block" />
      ) : (
        <div className="mt-0.5 hidden w-8 shrink-0 flex-col items-center gap-0.5 sm:flex">
          {isActionableSender ? (
            <button
              type="button"
              data-testid={avatarActionTestId}
              title={senderActionTitle}
              aria-label={avatarActionAriaLabel}
              onClick={handleAvatarOrSenderClick}
              className="shrink-0 cursor-pointer rounded-md transition-transform hover:scale-105 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <PokemonAvatar
                taskId={isOwner ? '_friday' : message.taskId}
                nodeId={targetNodeId}
                sessionId={message.sessionId}
                avatarPokemonId={resolvedAvatarPokemonId}
                label={senderDisplayName || message.taskTitle}
                size="lg"
              />
            </button>
          ) : (
            <PokemonAvatar
              taskId={isOwner ? '_friday' : message.taskId}
              nodeId={targetNodeId}
              sessionId={message.sessionId}
              avatarPokemonId={resolvedAvatarPokemonId}
              label={senderDisplayName || message.taskTitle}
              size="lg"
            />
          )}
          {resolvedSenderLevel !== null && (
            <span
              data-testid="message-sender-level"
              data-max-level={isMaxSenderLevel ? 'true' : 'false'}
              className={`font-pixel select-none text-[8px] leading-none tabular-nums ${
                isMaxSenderLevel
                  ? 'text-amber-500 dark:text-amber-400'
                  : 'text-muted-foreground/85'
              }`}
            >
              Lv.{resolvedSenderLevel}
            </span>
          )}
        </div>
      )}

      <div className={`flex min-w-0 ${columnWidthClass} flex-col items-start`}>
        {!grouped && (
          <header className="mb-1 flex flex-wrap items-center gap-1.5 px-0.5">
            <span
              data-testid={`group-message-mobile-avatar-${message.msgUid}`}
              className="inline-flex shrink-0 items-center gap-1 sm:hidden"
            >
              {isActionableSender ? (
                <button
                  type="button"
                  title={senderActionTitle}
                  aria-label={avatarActionAriaLabel}
                  onClick={handleAvatarOrSenderClick}
                  className="shrink-0 cursor-pointer rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                >
                  <PokemonAvatar
                    taskId={isOwner ? '_friday' : message.taskId}
                    nodeId={targetNodeId}
                    sessionId={message.sessionId}
                    avatarPokemonId={resolvedAvatarPokemonId}
                    label={senderDisplayName || message.taskTitle}
                    size="xs"
                  />
                </button>
              ) : (
                <PokemonAvatar
                  taskId={isOwner ? '_friday' : message.taskId}
                  nodeId={targetNodeId}
                  sessionId={message.sessionId}
                  avatarPokemonId={resolvedAvatarPokemonId}
                  label={senderDisplayName || message.taskTitle}
                  size="xs"
                />
              )}
              {resolvedSenderLevel !== null && (
                <span
                  className={`font-pixel select-none text-[8px] leading-none tabular-nums ${
                    isMaxSenderLevel
                      ? 'text-amber-500 dark:text-amber-400'
                      : 'text-muted-foreground/85'
                  }`}
                >
                  Lv.{resolvedSenderLevel}
                </span>
              )}
            </span>
            {isActionableSender ? (
              <button
                type="button"
                data-testid={senderActionTestId}
                title={senderActionTitle}
                onClick={handleAvatarOrSenderClick}
                className="cursor-pointer truncate text-xs font-semibold text-foreground transition-colors hover:text-primary hover:underline"
              >
                {senderDisplayName}
              </button>
            ) : (
              <span className="truncate text-xs font-semibold text-foreground">
                {senderDisplayName}
              </span>
            )}

            {senderEasterEggTitle && (
              <span
                data-testid={`pokemon-easter-egg-badge-${message.msgUid}`}
                className="shrink-0 rounded-sm border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300"
              >
                {senderEasterEggTitle}
              </span>
            )}

            {ownerMachineBadge && (
              <span
                data-testid={`group-message-owner-node-badge-${message.msgUid}`}
                className="font-pixel rounded-sm bg-muted px-1 py-0.5 text-[8px] font-medium leading-none text-muted-foreground"
              >
                {ownerMachineBadge}
              </span>
            )}

            {!isOwner && sourceLabel && (
              <button
                type="button"
                disabled={!message.taskId || !onFocusTask}
                onClick={() => {
                  if (message.taskId && onFocusTask) {
                    onFocusTask(message.taskId, message.nodeId);
                  }
                }}
                title={`点击定位到 ${sourceLabel}`}
                className="max-w-[320px] truncate text-[11px] text-muted-foreground/80 transition-colors hover:text-primary disabled:cursor-default disabled:hover:text-muted-foreground/80"
              >
                · {sourceLabel}
              </button>
            )}

            {message.needsUserAttention && (
              <span className="rounded-sm bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-destructive">
                需关注
              </span>
            )}

            {timeLabel && (
              <time className="font-pixel text-[9px] text-muted-foreground/75" dateTime={message.createdAt}>
                {timeLabel}
              </time>
            )}
          </header>
        )}

        <div
          data-testid={`group-message-bubble-${message.msgUid}`}
          onContextMenu={handleBubbleContextMenu}
          className={`w-fit max-w-full min-w-0 rounded-lg rounded-tl-sm border px-3.5 py-2 text-[13px] shadow-sm transition-colors ${bubbleSurfaceClass} ${
            isReport ? 'min-w-[min(320px,100%)]' : ''
          }`}
        >
          {renderStructuredMentionStrip()}
          {isReport ? (
            <div data-testid="group-report-card" className="space-y-2">
              {message.background && (
                <div className="rounded-lg border border-border/50 bg-background/60 px-3 py-2">
                  <div className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    背景
                  </div>
                  <CollapsibleContent
                    key={`bg:${message.msgUid}`}
                    maxHeightPx={COLLAPSED_BACKGROUND_MAX_HEIGHT_PX}
                    fadeFromClass="from-background via-background/85"
                    contentSignature={message.background}
                    testId="group-report-background"
                  >
                    <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-foreground/90">
                      {formatStructuredMentionPreview(message.background, effectiveMentionContext)}
                    </p>
                  </CollapsibleContent>
                </div>
              )}

              {message.conclusion && (
                <div className="rounded-lg border border-border/50 bg-background/80 px-3 py-2">
                  <div className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-primary">
                    结论
                  </div>
                  <CollapsibleContent
                    key={`conclusion:${message.msgUid}`}
                    maxHeightPx={COLLAPSED_CONTENT_MAX_HEIGHT_PX}
                    fadeFromClass="from-background via-background/85"
                    contentSignature={message.conclusion}
                    testId="group-report-conclusion"
                  >
                    <div className={GROUP_MARKDOWN_PROSE_CLASS}>
                      <ReactMarkdown
                        remarkPlugins={REMARK_PLUGINS}
                        rehypePlugins={bodyRehypePlugins as never}
                        components={MARKDOWN_COMPONENTS}
                      >
                        {escapeStructuredMentionTokensForMarkdown(preprocessMathMarkdown(message.conclusion))}
                      </ReactMarkdown>
                    </div>
                  </CollapsibleContent>
                </div>
              )}
            </div>
          ) : !isPureImageMessage ? (
            <CollapsibleContent
              key={`content:${message.msgUid}`}
              maxHeightPx={COLLAPSED_CONTENT_MAX_HEIGHT_PX}
              fadeFromClass="from-card via-card/90"
              contentSignature={message.content}
              testId="group-message-body"
            >
              <div className={GROUP_MARKDOWN_PROSE_CLASS}>
                <ReactMarkdown
                  remarkPlugins={REMARK_PLUGINS}
                  rehypePlugins={bodyRehypePlugins as never}
                  components={MARKDOWN_COMPONENTS}
                >
                  {preprocessMathMarkdown(message.content)}
                </ReactMarkdown>
              </div>
            </CollapsibleContent>
          ) : null}

          {renderArtifacts(!isReport && !isPureImageMessage)}
        </div>
      </div>
      {contextMenuPortal}
    </article>
  );
});

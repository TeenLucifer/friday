import { isValidElement, memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  CornerUpLeft,
  FileCode2,
  Image as ImageIcon,
  RefreshCw,
  Trash2,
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
import {
  formatOwnerDisplayName,
  isAgentToAgentDmChannel,
  isArchivedProjectChannel,
} from '@/modules/group-chat/channelDisplay';
import {
  buildQuoteExcerpt,
  copyImageAttachmentToClipboard,
  copyTextToClipboard,
  readCurrentWindowSelectionText,
  type ComposerReplyQuote,
} from '@/modules/group-chat/chatContextMenuHelpers';
import type { ChatAgentQuickCardTarget } from '@/modules/group-chat/components/ChatAgentQuickCard';
import { captureComposerFocusSnapshot } from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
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
import { readMessageDeliveryMode } from '@/modules/group-chat/utils/wave3Compat';
import {
  getPokemonAvatarById,
  getPokemonAvatarForTask,
  USER_RESERVED_POKEMON_ID,
} from '@/modules/group-chat/pokemonAvatars';
import {
  formatStructuredMentionPreview,
  hasStructuredMentionPlaceholder,
  resolveStructuredMentionBadges,
  type ResolvedStructuredMentionBadge,
  type ResolveStructuredMentionContext,
} from '@/modules/group-chat/structuredMentions';
import type { FridayMentionAttrs } from '@/modules/group-chat/tiptap/composerDocCodec';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import {
  getCurrentSelfPeerId,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import {
  AppContextMenu,
  ConfirmDialog,
  ImageLightboxModal,
  PixelCloseIcon,
  useContextMenu,
  type ContextMenuItem,
} from '@/shared/ui';
import type { GroupMessage } from '@/shared/types';

export type OpenMessageTerminalTarget = {
  taskId: string;
  agentId?: string | null;
  nodeId: string;
  sessionId?: string | null;
  provider?: string | null;
  label?: string | null;
};

type GroupChatMessageCardProps = {
  message: GroupMessage;
  /** True when the previous message in the timeline came from the same sender within 3 minutes. */
  grouped?: boolean;
  /** True in 1v1 DM channels where repeating the peer's sender name above every bubble is redundant. */
  hideSenderName?: boolean;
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
  /** Opens the lightweight in-chat agent popover card without switching the left navigation away from chat. */
  onOpenAgentQuickCard?: (target: ChatAgentQuickCardTarget) => void;
  /** Optimistic outgoing delivery state (sending / failed with independent retry & dismiss). */
  deliveryState?: {
    status: 'sending' | 'failed';
    errorMessage?: string | null;
    onRetry?: () => void;
    onDismiss?: () => void;
  };
  /** Phase 1 lightweight quote-reply callback invoked from the message context menu. */
  onQuoteMessage?: (quote: ComposerReplyQuote) => void;
  /** Deletes a single message after confirmation (returns `{ ok, error? }`). */
  onDeleteMessage?: (msgUid: string) => Promise<{ ok: boolean; error?: string } | void> | void;
  /** Explicit read-only lock (archived project, oversight DM, offline owner node) disables quote & delete actions. */
  readOnly?: boolean;
  /** Programmatically inserts a structured `@` mention pill for this sender into the composer. */
  onMentionSender?: (attrs: FridayMentionAttrs) => void;
  /** Opens the channel-wide image gallery lightbox starting at the clicked image. */
  onPreviewImage?: (payload: { src: string; filename: string; key: string; msgUid: string }) => void;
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

function extractReactNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child) => extractReactNodeText(child)).join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractReactNodeText(node.props.children);
  }
  return '';
}

function extractCodeBlockMeta(children: ReactNode): { language: string | null; codeText: string } {
  const firstChild = Array.isArray(children) ? children[0] : children;
  if (isValidElement<{ className?: string; children?: ReactNode }>(firstChild)) {
    const className = typeof firstChild.props.className === 'string' ? firstChild.props.className : '';
    const langMatch = /(?:^|\s)language-([a-zA-Z0-9_+#.-]+)/.exec(className);
    const rawText = extractReactNodeText(firstChild.props.children).replace(/\n$/, '');
    return {
      language: langMatch?.[1] ?? null,
      codeText: rawText,
    };
  }
  return {
    language: null,
    codeText: extractReactNodeText(children).replace(/\n$/, ''),
  };
}

function MarkdownCodeBlock({ children, className, ...rest }: ComponentProps<'pre'>) {
  // Tracks temporary "已复制" confirmation state after clicking the code block copy button.
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const { language, codeText } = useMemo(() => extractCodeBlockMeta(children), [children]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const handleCopyCode = () => {
    void copyTextToClipboard(codeText).then((ok) => {
      if (!ok || !mountedRef.current) return;
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) {
          setCopied(false);
        }
      }, 1600);
    });
  };

  return (
    <div
      data-testid="group-chat-code-block"
      className="group-chat-code-block not-prose my-2.5 max-w-full overflow-hidden rounded-lg"
    >
      <div
        data-testid="group-chat-code-header"
        className="group-chat-code-header flex items-center justify-between gap-2 px-3 py-1.5 text-[11px] text-slate-300"
      >
        <span
          data-testid="group-chat-code-lang"
          className="truncate font-mono text-[10.5px] tracking-wide text-slate-300/90"
        >
          {language || 'code'}
        </span>
        <button
          type="button"
          data-testid="group-chat-code-copy-btn"
          aria-label={copied ? '已复制代码' : '复制代码'}
          onMouseDown={(event) => event.preventDefault()}
          onClick={handleCopyCode}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 shrink-0 text-emerald-400" aria-hidden="true" />
              <span>已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>复制</span>
            </>
          )}
        </button>
      </div>
      <pre
        {...rest}
        className={className ? `max-w-full overflow-x-auto ${className}` : 'max-w-full overflow-x-auto'}
      >
        {children}
      </pre>
    </div>
  );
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
  pre: (props) => <MarkdownCodeBlock {...props} />,
  table: ({ children, ...rest }) => (
    <div
      data-testid="group-chat-markdown-table-wrap"
      className="group-chat-table-wrap my-3 max-w-full overflow-x-auto rounded-lg border border-[var(--surface-hairline)]"
    >
      <table {...rest}>{children}</table>
    </div>
  ),
};
const COLLAPSED_CONTENT_MAX_HEIGHT_PX = 420;
const COLLAPSED_BACKGROUND_MAX_HEIGHT_PX = 220;
const OVERFLOW_TOLERANCE_PX = 6;

const GROUP_MARKDOWN_PROSE_CLASS =
  'group-chat-markdown prose prose-sm max-w-none break-words text-[14px] leading-[1.55] text-foreground dark:prose-invert prose-headings:my-1.5 prose-headings:text-[14px] prose-headings:font-semibold prose-p:my-1 prose-p:text-[14px] prose-blockquote:my-1.5 prose-blockquote:border-l-border prose-blockquote:text-[13.5px] prose-blockquote:text-muted-foreground prose-code:rounded prose-code:bg-black/[0.06] dark:prose-code:bg-white/[0.08] prose-code:px-1 prose-code:py-0.5 prose-code:text-xs prose-code:before:content-none prose-code:after:content-none prose-pre:my-2 prose-pre:overflow-x-auto prose-pre:text-xs prose-li:text-[14px] prose-table:text-xs';

const GROUP_DOCUMENT_MARKDOWN_PROSE_CLASS =
  'group-chat-markdown group-chat-markdown--document prose prose-sm max-w-none break-words text-[14.5px] leading-[1.68] text-foreground dark:prose-invert prose-headings:font-semibold prose-headings:text-foreground prose-p:text-[14.5px] prose-blockquote:text-[14px] prose-blockquote:text-muted-foreground prose-code:rounded prose-code:bg-black/[0.06] dark:prose-code:bg-white/[0.08] prose-code:px-1.5 prose-code:py-0.5 prose-code:text-[12.5px] prose-code:before:content-none prose-code:after:content-none prose-pre:overflow-x-auto prose-pre:text-[12.5px] prose-li:text-[14.5px] prose-table:text-[13px]';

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
            className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/90 px-3 py-0.5 text-[11px] font-medium text-primary shadow-sm transition-colors hover:border-primary/40 hover:bg-primary/10 dark:text-[var(--gba-blue)]"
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
          <span className="truncate">图片加载失败 · 重试</span>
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
          ? 'group relative block w-fit max-w-full min-w-0 overflow-hidden rounded-xl bg-black/[0.04] transition-opacity hover:opacity-95 dark:bg-white/[0.04]'
          : 'group relative block shrink-0 overflow-hidden rounded-xl bg-black/[0.04] transition-opacity hover:opacity-95 dark:bg-white/[0.04]'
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

/** Rendered by GroupChatPanel as minimal modern IM chat bubbles with clean solid fills, hover quick actions, and pixel Pokémon avatars. */
export const GroupChatMessageCard = memo(function GroupChatMessageCard({
  message,
  grouped = false,
  hideSenderName = false,
  ownerSessionLabel = null,
  participantNameFallback = null,
  senderAvatarPokemonId = null,
  senderLevel: _senderLevel = null,
  agentAvatarIndex,
  resolvedMentions,
  mentionContext,
  resolveArtifact,
  onOpenArtifact,
  onFocusTask,
  onStartDirectMessage,
  onOpenTerminal,
  onOpenAgentQuickCard,
  deliveryState,
  onQuoteMessage,
  onDeleteMessage,
  readOnly = false,
  onMentionSender: _onMentionSender,
  onPreviewImage,
  highlighted = false,
}: GroupChatMessageCardProps) {
  void _senderLevel;
  void _onMentionSender;
  const { nodes, selfPeerId } = useNodes();
  const groupChatContext = useGroupChatOptional();
  const contextChannelForMessage =
    groupChatContext?.channels?.find((ch) => ch.id === message.channelId)
    ?? (groupChatContext?.activeChannel?.id === message.channelId ? groupChatContext.activeChannel : null);
  const isContextChannelReadOnly = Boolean(
    (contextChannelForMessage
      && (isArchivedProjectChannel(contextChannelForMessage)
        || isAgentToAgentDmChannel(contextChannelForMessage)
        || Boolean(contextChannelForMessage.ownerOffline)))
    || isAgentToAgentDmChannel({
      id: message.channelId,
      kind: message.channelId.startsWith('dm:') ? 'dm' : 'group',
      participants: contextChannelForMessage?.participants ?? [],
    }),
  );
  const isEffectiveReadOnly = Boolean(readOnly || isContextChannelReadOnly);
  const effectiveDeleteMessage = isEffectiveReadOnly
    ? undefined
    : onDeleteMessage
      ?? (groupChatContext?.deleteMessage
        ? (uid: string) => groupChatContext.deleteMessage!(uid, message.channelId)
        : undefined);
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
                ? 'border border-[#E6CFA0] bg-[#FFF4D8] text-[var(--gba-gold-text,#975800)] dark:border-transparent dark:bg-[#FFD16A]/15'
                : isUser
                  ? 'border border-[#B7D3F5] bg-white text-[#2055AC] dark:border-[color-mix(in_srgb,var(--gba-blue)_32%,transparent)] dark:bg-[color-mix(in_srgb,var(--gba-brand)_22%,transparent)] dark:text-[var(--gba-blue)]'
                  : 'bg-[#DFEDFF] text-[#2055AC] dark:bg-[color-mix(in_srgb,var(--gba-brand)_20%,transparent)] dark:text-[var(--gba-blue)]'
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
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [isDeletingMessage, setIsDeletingMessage] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Tracks transient "已复制" feedback for the restrained bottom copy button on frameless Agent messages.
  const [docCopied, setDocCopied] = useState(false);
  const docCopyTimerRef = useRef<number | null>(null);
  const docMountedRef = useRef(true);

  useEffect(() => {
    docMountedRef.current = true;
    return () => {
      docMountedRef.current = false;
      if (docCopyTimerRef.current !== null) {
        window.clearTimeout(docCopyTimerRef.current);
        docCopyTimerRef.current = null;
      }
    };
  }, []);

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

  const sourceLabel = [
    message.nodeName || (!isRemoteNode(normalizeAvatarNodeId(targetNodeId), selfPeerId) ? '本机' : targetNodeId),
    message.taskTitle && message.taskTitle !== senderDisplayName ? message.taskTitle : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const resolvedUserSenderName =
    rawSenderName && rawSenderName !== '我'
      ? rawSenderName
      : cleanParticipantName || fallbackUserDisplayName || rawSenderName || '我';
  const quoteSenderName = isUser ? resolvedUserSenderName : senderDisplayName;
  const fullCopyMarkdown = isReport
    ? [message.background?.trim(), message.conclusion?.trim()].filter(Boolean).join('\n\n') || message.content
    : message.content;

  const handleBubbleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    // Snapshot the active window selection immediately on contextmenu so menu focus/click never loses it.
    contextMenu.open(event, {
      kind: 'bubble',
      selectedText: readCurrentWindowSelectionText(),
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

  const handleConfirmDeleteMessage = async () => {
    if (!effectiveDeleteMessage || isDeletingMessage) return;
    setIsDeletingMessage(true);
    setDeleteError(null);
    try {
      const result = await effectiveDeleteMessage(message.msgUid);
      if (result && result.ok === false) {
        setDeleteError(result.error || '删除消息失败，请稍后重试');
        return;
      }
      setDeleteConfirmOpen(false);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : '删除消息失败，请稍后重试');
    } finally {
      setIsDeletingMessage(false);
    }
  };

  // Locked v3.4.2 message context menu: strictly 3 actions — 复制 / 引用 / 删除.
  const contextMenuItems = useMemo<ContextMenuItem[]>(() => {
    const data = contextMenu.state?.data;
    if (!data) return [];

    const items: ContextMenuItem[] = [
      {
        id: 'copy',
        label: '复制',
        icon: <Copy className="h-3.5 w-3.5" />,
        onSelect: () => {
          if (data.selectedText) {
            void copyTextToClipboard(data.selectedText);
            return;
          }
          if (data.kind === 'image') {
            void copyImageAttachmentToClipboard({
              blobUrl: data.image.blobUrl ?? '',
              fallbackText: data.image.openPath || data.image.displayName,
            });
            return;
          }
          void copyTextToClipboard(fullCopyMarkdown);
        },
      },
    ];

    if (!deliveryState && !isEffectiveReadOnly && onQuoteMessage && !isSystem) {
      items.push({
        id: 'quote-reply',
        label: '引用',
        icon: <CornerUpLeft className="h-3.5 w-3.5" />,
        onSelect: handleTriggerQuoteReply,
      });
    }

    if (!deliveryState && !isEffectiveReadOnly && effectiveDeleteMessage) {
      items.push({
        id: 'delete-message',
        label: '删除',
        icon: <Trash2 className="h-3.5 w-3.5" />,
        danger: true,
        onSelect: () => {
          setDeleteError(null);
          setDeleteConfirmOpen(true);
        },
      });
    }

    return items;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    contextMenu.state,
    effectiveDeleteMessage,
    fullCopyMarkdown,
    isEffectiveReadOnly,
    isSystem,
    message.msgUid,
    onQuoteMessage,
    quoteSenderName,
  ]);

  const contextMenuPortal = (
    <>
      <AppContextMenu
        anchor={contextMenu.state?.anchor ?? null}
        items={contextMenuItems}
        onClose={contextMenu.close}
        ariaLabel="消息操作菜单"
        testId={`group-message-context-menu-${message.msgUid}`}
      />
      {deleteConfirmOpen ? (
        <ConfirmDialog
          open={deleteConfirmOpen}
          onOpenChange={(nextOpen) => {
            if (isDeletingMessage) return;
            setDeleteConfirmOpen(nextOpen);
            if (!nextOpen) setDeleteError(null);
          }}
          title="删除消息"
          description="确认删除这条消息？删除后将无法恢复。"
          confirmLabel={isDeletingMessage ? '删除中…' : '删除'}
          cancelLabel="取消"
          danger
          loading={isDeletingMessage}
          onConfirm={handleConfirmDeleteMessage}
          testId={`group-message-delete-confirm-${message.msgUid}`}
        >
          {deleteError ? (
            <p className="mt-2 rounded bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
              {deleteError}
            </p>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </>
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
                onPreview={({ src, filename }) => {
                  if (onPreviewImage) {
                    onPreviewImage({
                      src,
                      filename,
                      key: `${message.msgUid}::${item.key}`,
                      msgUid: message.msgUid,
                    });
                  } else {
                    setLightboxImage({ src, filename });
                  }
                }}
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
                ? 'mt-2 flex flex-wrap gap-1.5 border-t border-black/[0.06] pt-2 dark:border-white/[0.07]'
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
                  className="inline-flex max-w-full items-center gap-1.5 bg-black/[0.05] px-2.5 py-1 font-mono text-[11px] text-foreground/90 transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-black/[0.09] dark:bg-white/[0.06] dark:hover:bg-white/[0.11]"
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
          <div className="inline-flex max-w-[85%] items-center gap-1.5 rounded-full bg-[#E9EFF7] px-3 py-0.5 text-[11px] leading-snug text-muted-foreground dark:bg-muted/55">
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
          highlighted
            ? 'rounded-xl bg-[#FFF4D8]/80 ring-2 ring-[var(--gba-gold-fill,#F0AE25)] transition-all dark:bg-[#FFD16A]/15'
            : ''
        }`}
      >
        <div
          data-testid={`group-message-bubble-${message.msgUid}`}
          onContextMenu={handleBubbleContextMenu}
          className={`w-fit max-w-[80%] border text-xs transition-colors [clip-path:var(--gba-cut-sm)] ${
            isAlert
              ? 'border-red-300 bg-[#FEF2F2] px-4 py-2.5 text-red-900 shadow-sm dark:border-destructive/40 dark:bg-destructive/10 dark:text-foreground'
              : 'border-[var(--surface-hairline)] bg-[#EDF2F8] px-3.5 py-1.5 text-muted-foreground dark:bg-[var(--surface-bubble)]'
          }`}
        >
          {(isAlert || sourceLabel || timeLabel) && (
            <header className="mb-1 flex flex-wrap items-center justify-center gap-1.5 text-[11px]">
              {isAlert && (
                <span className="inline-flex items-center gap-1 font-medium text-destructive">
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span>系统提示</span>
                </span>
              )}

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
                  {isAlert ? `· ${sourceLabel}` : sourceLabel}
                </button>
              )}

              {timeLabel && (
                <time className="font-pixel text-[9px] text-muted-foreground/75" dateTime={message.createdAt}>
                  {timeLabel}
                </time>
              )}
            </header>
          )}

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

  // 2. User-authored message: right-aligned soft translucent primary bubble + Boss "YES Pikachu" avatar (3-min grouping hides duplicate avatar).
  const deliveryMode = readMessageDeliveryMode(message);
  const isStatusOnly = deliveryMode === 'status';

  if (isUser) {
    return (
      <article
        data-testid={`group-message-${message.msgUid}`}
        data-msg-uid={message.msgUid}
        data-delivery-mode={deliveryMode}
        data-delivery-status={deliveryState?.status}
        data-highlighted={highlighted ? 'true' : undefined}
        data-sender-type={message.senderType}
        data-message-kind={message.kind}
        data-bubble-align="right"
        data-grouped={grouped ? 'true' : 'false'}
        className={`flex w-full items-start justify-end gap-2.5 ${grouped ? '-mt-1.5' : ''} ${
          highlighted
            ? 'rounded-2xl bg-[#FFF4D8]/80 p-1 ring-2 ring-[var(--gba-gold-fill,#F0AE25)] transition-all dark:bg-[#FFD16A]/15'
            : ''
        }`}
      >
        <div className="relative flex w-auto max-w-[min(74%,640px)] min-w-0 flex-col items-end">
          <div className="flex max-w-full items-center justify-end gap-2">
            {isStatusOnly && !deliveryState && (
              <span
                data-testid={`group-message-status-only-badge-${message.msgUid}`}
                title="仅同步展示，不触发任何成员自动唤醒"
                className="inline-flex shrink-0 items-center border border-[var(--surface-hairline)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground [clip-path:var(--gba-cut-sm)]"
                style={{
                  backgroundColor: 'color-mix(in srgb, hsl(var(--muted-foreground)) 10%, transparent)',
                }}
              >
                仅同步
              </span>
            )}
            {deliveryState?.status === 'sending' && (
              <span
                data-testid={`group-message-sending-${message.msgUid}`}
                role="status"
                className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground"
              >
                <Clock className="h-3 w-3 shrink-0" />
                <span>发送中</span>
              </span>
            )}
            {deliveryState?.status === 'failed' && (
              <div
                data-testid={`group-message-failed-${message.msgUid}`}
                role="alert"
                className="flex shrink-0 items-center gap-1.5 text-[11px]"
              >
                <span
                  title={deliveryState.errorMessage || '发送失败'}
                  className="inline-flex items-center gap-1 font-medium text-destructive"
                >
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>发送失败</span>
                </span>
                {deliveryState.onRetry && (
                  <button
                    type="button"
                    data-testid={`group-message-retry-${message.msgUid}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={deliveryState.onRetry}
                    className="inline-flex items-center gap-0.5 rounded border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--gba-blue)] transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    <RefreshCw className="h-2.5 w-2.5 shrink-0" />
                    <span>重试</span>
                  </button>
                )}
                {deliveryState.onDismiss && (
                  <button
                    type="button"
                    data-testid={`group-message-dismiss-failed-${message.msgUid}`}
                    aria-label="移除失败消息"
                    title="移除"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={deliveryState.onDismiss}
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                  >
                    <PixelCloseIcon className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>
            )}
            <div
              data-testid={`group-message-bubble-${message.msgUid}`}
              onContextMenu={handleBubbleContextMenu}
              className={`w-fit max-w-full min-w-0 border px-3.5 py-2 text-[14px] leading-[1.55] text-foreground shadow-sm transition-colors [clip-path:var(--gba-cut)] ${
                deliveryState?.status === 'failed'
                  ? 'border-destructive/50 bg-[var(--surface-self-bubble)]'
                  : 'border-[#B7D3F5] bg-[var(--surface-self-bubble)] dark:border-primary/25'
              } ${deliveryState?.status === 'sending' ? 'opacity-85' : ''}`}
            >
              {renderStructuredMentionStrip()}
              {!isPureImageMessage && (
                <CollapsibleContent
                  key={`content:${message.msgUid}`}
                  maxHeightPx={COLLAPSED_CONTENT_MAX_HEIGHT_PX}
                  fadeFromClass="from-[var(--surface-self-bubble)] via-[var(--surface-self-bubble)] dark:from-background dark:via-background/85"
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
        </div>

        {grouped ? (
          <span aria-hidden="true" className="h-8 w-8 shrink-0" />
        ) : (
          <PokeBallAvatar size="lg" className="mt-0.5 shrink-0" />
        )}
        {contextMenuPortal}
      </article>
    );
  }

  // 3. Owner (_friday) & Agent member messages: 36px pixel Pokémon avatar + quiet sender header + frameless document-style rich Markdown.
  const columnWidthClass = 'w-full max-w-[min(92%,820px)]';
  const handleCopyDocumentMessage = () => {
    void copyTextToClipboard(fullCopyMarkdown).then((ok) => {
      if (!ok || !docMountedRef.current) return;
      setDocCopied(true);
      if (docCopyTimerRef.current !== null) {
        window.clearTimeout(docCopyTimerRef.current);
      }
      docCopyTimerRef.current = window.setTimeout(() => {
        docCopyTimerRef.current = null;
        if (docMountedRef.current) {
          setDocCopied(false);
        }
      }, 1600);
    });
  };
  const canOpenQuickCard = Boolean(
    onOpenAgentQuickCard && (dmTaskId || messageAgentId || authoritativeAgentMeta?.id),
  );
  const canOpenTerminal = Boolean(!canOpenQuickCard && onOpenTerminal && dmTaskId);
  const canStartDm = Boolean(!canOpenQuickCard && !canOpenTerminal && onStartDirectMessage && dmTaskId);
  const handleAvatarOrSenderClick = () => {
    if (canOpenQuickCard && onOpenAgentQuickCard) {
      onOpenAgentQuickCard({
        agentId: messageAgentId || authoritativeAgentMeta?.id || null,
        nodeId: targetNodeId,
        taskId: dmTaskId,
        sessionId: message.sessionId ?? null,
        provider: message.provider ?? null,
        displayName: senderDisplayName || message.taskTitle || dmTaskId || '成员',
        avatarPokemonId: resolvedAvatarPokemonId,
        isOwner,
        returnComposerFocus: captureComposerFocusSnapshot(),
      });
      return;
    }
    if (!dmTaskId) return;
    if (onOpenTerminal) {
      onOpenTerminal({
        taskId: dmTaskId,
        agentId: messageAgentId || authoritativeAgentMeta?.id || null,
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
  const isActionableSender = canOpenQuickCard || canOpenTerminal || canStartDm;
  const senderActionTitle = canOpenQuickCard
    ? '查看成员信息'
    : canOpenTerminal
      ? '打开终端 CLI'
      : '点击发起单聊';
  const avatarActionAriaLabel = canOpenQuickCard
    ? `查看 ${senderDisplayName} 成员信息`
    : canOpenTerminal
      ? `打开 ${senderDisplayName} 终端 CLI`
      : `与 ${senderDisplayName} 发起单聊`;
  const avatarActionTestId = canOpenQuickCard
    ? `group-message-avatar-card-${message.msgUid}`
    : canOpenTerminal
      ? `group-message-avatar-terminal-${message.msgUid}`
      : `group-message-avatar-dm-${message.msgUid}`;
  const senderActionTestId = canOpenQuickCard
    ? `group-message-sender-card-${message.msgUid}`
    : canOpenTerminal
      ? `group-message-sender-terminal-${message.msgUid}`
      : `group-message-sender-dm-${message.msgUid}`;
  const showSenderHeader = !grouped && (!hideSenderName || Boolean(message.needsUserAttention));

  return (
    <article
      data-testid={`group-message-${message.msgUid}`}
      data-msg-uid={message.msgUid}
      data-delivery-mode={deliveryMode}
      data-highlighted={highlighted ? 'true' : undefined}
      data-sender-type={message.senderType}
      data-message-kind={message.kind}
      data-bubble-align="left"
      data-frameless="true"
      data-grouped={grouped ? 'true' : 'false'}
      className={`group/msg flex w-full items-start justify-start gap-2.5 ${grouped ? '-mt-1.5' : ''} ${
        highlighted
          ? 'rounded-2xl bg-[#FFF4D8]/80 p-1 ring-2 ring-[var(--gba-gold-fill,#F0AE25)] transition-all dark:bg-[#FFD16A]/15'
          : ''
      }`}
    >
      {grouped ? (
        <span aria-hidden="true" className="h-9 w-9 shrink-0" />
      ) : (
        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center">
          {isActionableSender ? (
            <button
              type="button"
              data-testid={avatarActionTestId}
              title={senderActionTitle}
              aria-label={avatarActionAriaLabel}
              onMouseDown={canOpenQuickCard ? (event) => event.preventDefault() : undefined}
              onClick={handleAvatarOrSenderClick}
              className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl transition-transform hover:scale-105 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <PokemonAvatar
                taskId={isOwner ? '_friday' : message.taskId}
                nodeId={targetNodeId}
                sessionId={message.sessionId}
                avatarPokemonId={resolvedAvatarPokemonId}
                label={senderDisplayName || message.taskTitle}
                size="lg"
                boxClassName="h-9 w-9"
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
              boxClassName="h-9 w-9"
            />
          )}
        </div>
      )}

      <div className={`relative flex min-w-0 ${columnWidthClass} flex-col items-start`}>
        {showSenderHeader && (
          <header className="mb-1 flex min-w-0 items-center gap-1.5 px-0.5">
            {!hideSenderName && (
              isActionableSender ? (
                <button
                  type="button"
                  data-testid={senderActionTestId}
                  title={senderActionTitle}
                  onMouseDown={canOpenQuickCard ? (event) => event.preventDefault() : undefined}
                  onClick={handleAvatarOrSenderClick}
                  className="cursor-pointer truncate text-[12px] font-medium text-muted-foreground/85 transition-colors hover:text-foreground"
                >
                  {senderDisplayName}
                </button>
              ) : (
                <span className="truncate text-[12px] font-medium text-muted-foreground/85">
                  {senderDisplayName}
                </span>
              )
            )}

            {message.needsUserAttention && (
              <span className="rounded-md bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-destructive">
                需关注
              </span>
            )}

            {isStatusOnly && (
              <span
                data-testid={`group-message-status-only-badge-${message.msgUid}`}
                title="仅同步展示，不触发任何成员自动唤醒"
                className="inline-flex shrink-0 items-center border border-[var(--surface-hairline)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground [clip-path:var(--gba-cut-sm)]"
                style={{
                  backgroundColor: 'color-mix(in srgb, hsl(var(--muted-foreground)) 10%, transparent)',
                }}
              >
                仅同步
              </span>
            )}
          </header>
        )}

        {!showSenderHeader && isStatusOnly && (
          <div className="mb-1 flex items-center px-0.5">
            <span
              data-testid={`group-message-status-only-badge-${message.msgUid}`}
              title="仅同步展示，不触发任何成员自动唤醒"
              className="inline-flex shrink-0 items-center border border-[var(--surface-hairline)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground [clip-path:var(--gba-cut-sm)]"
              style={{
                backgroundColor: 'color-mix(in srgb, hsl(var(--muted-foreground)) 10%, transparent)',
              }}
            >
              仅同步
            </span>
          </div>
        )}

        <div
          data-testid={`group-message-bubble-${message.msgUid}`}
          data-frameless="true"
          onContextMenu={handleBubbleContextMenu}
          className="w-full min-w-0 max-w-full bg-transparent p-0.5 text-[14.5px] leading-[1.68] text-foreground"
        >
          {renderStructuredMentionStrip()}
          {isReport ? (
            <div data-testid="group-report-card" className="space-y-3">
              {message.background && (
                <div className="border-l-2 border-[var(--surface-hairline)] pl-3">
                  <div className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    背景
                  </div>
                  <CollapsibleContent
                    key={`bg:${message.msgUid}`}
                    maxHeightPx={COLLAPSED_BACKGROUND_MAX_HEIGHT_PX}
                    fadeFromClass="from-[var(--surface-chat)] via-[var(--surface-chat)]"
                    contentSignature={message.background}
                    testId="group-report-background"
                  >
                    <p className="whitespace-pre-wrap break-words text-[14px] leading-relaxed text-foreground/90">
                      {formatStructuredMentionPreview(message.background, effectiveMentionContext)}
                    </p>
                  </CollapsibleContent>
                </div>
              )}

              {message.conclusion && (
                <div className="border-l-2 border-[color-mix(in_srgb,var(--gba-blue)_45%,transparent)] pl-3">
                  <div className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-primary dark:text-[var(--gba-blue)]">
                    结论
                  </div>
                  <CollapsibleContent
                    key={`conclusion:${message.msgUid}`}
                    maxHeightPx={COLLAPSED_CONTENT_MAX_HEIGHT_PX}
                    fadeFromClass="from-[var(--surface-chat)] via-[var(--surface-chat)]"
                    contentSignature={message.conclusion}
                    testId="group-report-conclusion"
                  >
                    <div className={GROUP_DOCUMENT_MARKDOWN_PROSE_CLASS}>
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
              fadeFromClass="from-[var(--surface-chat)] via-[var(--surface-chat)]"
              contentSignature={message.content}
              testId="group-message-body"
            >
              <div className={GROUP_DOCUMENT_MARKDOWN_PROSE_CLASS}>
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

        {((!isPureImageMessage && fullCopyMarkdown.trim().length > 0)
          || (!deliveryState && !isEffectiveReadOnly && onQuoteMessage)
          || timeLabel) && (
          <footer
            data-testid={`group-message-doc-footer-${message.msgUid}`}
            className="mt-1 flex items-center gap-2.5 px-0.5 text-[11px] text-muted-foreground/65 opacity-80 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100"
          >
            {!isPureImageMessage && fullCopyMarkdown.trim().length > 0 && (
              <button
                type="button"
                data-testid={`group-message-doc-copy-${message.msgUid}`}
                aria-label={docCopied ? '已复制消息内容' : '复制消息内容'}
                onMouseDown={(event) => event.preventDefault()}
                onClick={handleCopyDocumentMessage}
                className="inline-flex items-center gap-1 rounded px-1 py-0.5 transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                {docCopied ? (
                  <>
                    <Check className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>复制</span>
                  </>
                )}
              </button>
            )}

            {!deliveryState && !isEffectiveReadOnly && onQuoteMessage && (
              <button
                type="button"
                data-testid={`group-message-doc-quote-${message.msgUid}`}
                aria-label="引用消息"
                onMouseDown={(event) => event.preventDefault()}
                onClick={handleTriggerQuoteReply}
                className="inline-flex items-center gap-1 rounded px-1 py-0.5 transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <CornerUpLeft className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>引用</span>
              </button>
            )}

            {timeLabel && (
              <time
                data-testid={`group-message-doc-time-${message.msgUid}`}
                className="font-mono text-[10px] tabular-nums text-muted-foreground/60"
                dateTime={message.createdAt}
              >
                {timeLabel}
              </time>
            )}
          </footer>
        )}
      </div>
      {contextMenuPortal}
    </article>
  );
});

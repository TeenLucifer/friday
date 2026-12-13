import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ComponentProps,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  TouchEvent as ReactTouchEvent,
} from 'react';
import {
  Trash2,
  Copy,
  CornerUpLeft,
  FileCode2,
  FileText,
  Image as ImageIcon,
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';

import {
  extractCloudCliAssetImageFilename,
  formatOwnerDisplayName,
  formatStructuredMentionPreview,
  isImageArtifactPath,
  loadAuthenticatedChatImageUrl,
  loadAuthenticatedSyncBlobUrl,
  lookupAuthoritativeAgentMeta,
  PokemonAvatar,
  resolveStructuredMentionBadge,
  resolveStructuredMentionBadges,
  STRUCTURED_MENTION_TOKEN_REGEX,
  type AgentAvatarIndex,
  type ResolvedStructuredMentionBadge,
  type ResolveStructuredMentionContext,
} from '@/modules/group-chat';
import { COORDINATOR_TASK_ID, getCurrentSelfPeerId, normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupMessage,
  GroupMessageAttachment,
  MobileFilePreviewTarget,
} from '@/shared/types';

export type MobileMessageQuote = {
  msgUid: string;
  senderName: string;
  excerpt: string;
};

export type MobileMessageFileRef = {
  key: string;
  filePath: string;
  title: string;
  nodeId: string;
};

type MobileMessageImageRef = {
  key: string;
  filename: string;
  nodeId: string;
  blobSha256?: string | null;
  assetFilename?: string | null;
  artifactPath?: string | null;
};

export type MobileMessageBubbleProps = {
  message: GroupMessage;
  channelId: string;
  isGroupChannel: boolean;
  /** True when the previous message came from the same sender within 3 minutes. */
  grouped?: boolean;
  /** True when this bubble should temporarily highlight (e.g. jumped from search). */
  highlighted?: boolean;
  /** True when this bubble's floating long-press pill bar is currently open. */
  actionBarOpen?: boolean;
  /** Optional authoritative agent avatar index from GroupChatContext. */
  agentAvatarIndex?: AgentAvatarIndex | null;
  /** Optional fallback display name from live channel participants. */
  participantNameFallback?: string | null;
  /** Optional live owner session label when raw senderName is bare `星期五`. */
  ownerSessionLabel?: string | null;
  /** Optional resolved avatar Pokemon ID from live members. */
  senderAvatarPokemonId?: number | null;
  /** Optional mention resolution context for displaying `@{id}` inline cleanly. */
  mentionContext?: ResolveStructuredMentionContext;
  /** Increments on blob sync delta so missing images auto-retry. */
  blobSyncVersion?: number;
  /** Local peer ID for canonical multi-node normalization. */
  selfPeerId?: string;
  onOpenActionBar?: (msgUid: string) => void;
  onCloseActionBar?: () => void;
  onCopyMessage?: (text: string) => void;
  onQuoteMessage?: (quote: MobileMessageQuote) => void;
  onDeleteMessage?: (msgUid: string) => void;
  onPreviewImage?: (button: HTMLButtonElement) => void;
  onOpenFile?: (target: MobileFilePreviewTarget) => void;
  onAvatarTap?: (message: GroupMessage) => void;
};

const TIME_DIVIDER_GAP_MS = 5 * 60 * 1000;
const MERGE_WINDOW_MS = 3 * 60 * 1000;
const LONG_PRESS_DURATION_MS = 400;
const LONG_PRESS_MOVE_THRESHOLD_PX = 10;
const PILL_TOP_CLEARANCE_PX = 68;
const PILL_FALLBACK_TOP_CLEARANCE_PX = 140;
const PILL_VIEWPORT_PADDING_PX = 12;
const ESTIMATED_ACTION_PILL_WIDTH_PX = 212;

const REMARK_PLUGINS: ComponentProps<typeof ReactMarkdown>['remarkPlugins'] = [
  remarkGfm,
  remarkMath,
];

const REHYPE_PLUGINS: ComponentProps<typeof ReactMarkdown>['rehypePlugins'] = [
  [rehypeKatex, { throwOnError: false, strict: false }],
];

function isExternalHref(href?: string): boolean {
  const trimmed = href?.trim() ?? '';
  if (!trimmed || trimmed.startsWith('#')) return false;
  return /^(?:https?:\/\/|\/\/|mailto:|tel:)/i.test(trimmed) || !trimmed.startsWith('/');
}

const MOBILE_MARKDOWN_COMPONENTS: ComponentProps<typeof ReactMarkdown>['components'] = {
  a: ({ href, children, ...rest }) => {
    const external = isExternalHref(href);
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
    <div
      data-testid="group-chat-markdown-table-wrap"
      className="my-2 max-w-full overflow-x-auto"
    >
      <table {...rest}>{children}</table>
    </div>
  ),
  pre: ({ children, ...rest }) => (
    <pre
      {...rest}
      className="my-2 max-w-full overflow-x-auto bg-black/10 p-2.5 text-[12px] leading-relaxed [clip-path:var(--gba-cut)] dark:bg-black/30"
    >
      {children}
    </pre>
  ),
};

const SKIPPED_MENTION_TAGS = new Set(['code', 'pre', 'a', 'kbd', 'samp', 'math', 'script', 'style']);
const ESCAPED_STRUCTURED_MENTION_REGEX = /@\{([A-Za-z0-9:._-]+)(?:\|([^}\n]+))?\}/g;

type MobileHastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: MobileHastNode[];
};

/**
 * Protects `@{...}` structured mention tokens from Markdown emphasis parsing (e.g. underscores in task IDs)
 * while leaving fenced and inline code untouched.
 */
function prepareMobileMentionMarkdown(raw: string): string {
  if (!raw || !raw.includes('@{')) return raw;
  return raw.replace(
    /(```[\s\S]*?```|`[^`\n]+`)|(@\{[A-Za-z0-9:._-]+(?:\|[^}\n]+)?\})/g,
    (match, codeSegment: string | undefined, token: string | undefined) => {
      if (codeSegment) return codeSegment;
      if (!token) return match;
      return token.replace(/([_*])/g, '\\$1');
    },
  );
}

function splitTextIntoStructuredMentionNodes(
  text: string,
  mentionBadges: readonly ResolvedStructuredMentionBadge[],
  mentionContext: ResolveStructuredMentionContext | undefined,
  pillClassName: string,
): MobileHastNode[] | null {
  if (!text || !text.includes('@')) return null;

  const hasStructuredToken = text.includes('@{');
  const labelMap = new Map<string, ResolvedStructuredMentionBadge>();
  const sortedLabels: string[] = [];
  if (mentionBadges.length > 0) {
    for (const badge of mentionBadges) {
      const names = [badge.displayName, ...(badge.matchAliases ?? [])];
      for (const candidate of names) {
        const trimmed = candidate?.trim();
        if (trimmed && !labelMap.has(trimmed)) {
          labelMap.set(trimmed, badge);
          sortedLabels.push(trimmed);
        }
      }
    }
    sortedLabels.sort((a, b) => b.length - a.length);
  }

  if (!hasStructuredToken && sortedLabels.length === 0) {
    return null;
  }

  const out: MobileHastNode[] = [];
  let cursor = 0;
  let matchedAny = false;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === 'text') {
      prev.value = `${prev.value ?? ''}${chunk}`;
    } else {
      out.push({ type: 'text', value: chunk });
    }
  };

  while (cursor < text.length) {
    const atIndex = text.indexOf('@', cursor);
    if (atIndex === -1) {
      pushText(text.slice(cursor));
      break;
    }
    if (atIndex > cursor) {
      pushText(text.slice(cursor, atIndex));
    }

    const slice = text.slice(atIndex);
    const prevChar = atIndex > 0 ? text.charAt(atIndex - 1) : '';
    const isValidLeadingBoundary = !prevChar || !/[A-Za-z0-9._%+-]/.test(prevChar);
    let matchedBadge: ResolvedStructuredMentionBadge | null = null;
    let consumedLength = 0;

    if (slice.startsWith('@{')) {
      ESCAPED_STRUCTURED_MENTION_REGEX.lastIndex = 0;
      const m = ESCAPED_STRUCTURED_MENTION_REGEX.exec(slice);
      if (m && m.index === 0) {
        const rawId = m[1];
        const fallbackLabel = m[2]?.trim();
        const existingBadge = mentionBadges.find((b) => b.id === rawId);
        const resolved = existingBadge ?? resolveStructuredMentionBadge(rawId, mentionContext);
        if (resolved) {
          matchedBadge =
            fallbackLabel && (!mentionContext || resolved.displayName === rawId || resolved.displayName === rawId.split(':').pop())
              ? { ...resolved, displayName: fallbackLabel }
              : resolved;
        }
        consumedLength = m[0].length;
      }
    }

    if (!matchedBadge && isValidLeadingBoundary && sortedLabels.length > 0) {
      const afterAt = slice.slice(1);
      for (const label of sortedLabels) {
        if (afterAt.startsWith(label)) {
          const nextChar = afterAt.charAt(label.length);
          const isWordBoundary = !nextChar || !/[A-Za-z0-9_-]/.test(nextChar);
          if (isWordBoundary) {
            matchedBadge = labelMap.get(label) ?? null;
            consumedLength = 1 + label.length;
            break;
          }
        }
      }
    }

    if (matchedBadge && consumedLength > 0) {
      matchedAny = true;
      out.push({
        type: 'element',
        tagName: 'span',
        properties: {
          className: [pillClassName],
          'data-mobile-mention-pill': 'true',
          'data-mention-id': matchedBadge.id,
        },
        children: [{ type: 'text', value: `@${matchedBadge.displayName}` }],
      });
      cursor = atIndex + consumedLength;
    } else {
      pushText('@');
      cursor = atIndex + 1;
    }
  }

  return matchedAny ? out : null;
}

function createMobileRehypeMentionsPlugin(
  mentionBadges: readonly ResolvedStructuredMentionBadge[],
  mentionContext: ResolveStructuredMentionContext | undefined,
  isSelf: boolean,
) {
  const pillClassName = isSelf
    ? 'mx-0.5 inline-flex items-center rounded border border-primary/20 bg-[var(--surface-card)] px-1.5 py-0.5 align-baseline text-[13px] font-medium leading-none text-[var(--gba-blue)] dark:border-primary/35 dark:bg-primary/20'
    : 'mx-0.5 inline-flex items-center rounded bg-[var(--gba-cta)] px-1.5 py-0.5 align-baseline text-[13px] font-medium leading-none text-[var(--gba-blue)]';

  return function mobileRehypeMentions() {
    return (tree: MobileHastNode) => {
      const walk = (node: MobileHastNode) => {
        if (!Array.isArray(node.children) || node.children.length === 0) return;
        if (node.type === 'element' && node.tagName && SKIPPED_MENTION_TAGS.has(node.tagName)) {
          return;
        }
        const nextChildren: MobileHastNode[] = [];
        for (const child of node.children) {
          if (child.type === 'text' && typeof child.value === 'string') {
            const replaced = splitTextIntoStructuredMentionNodes(
              child.value,
              mentionBadges,
              mentionContext,
              pillClassName,
            );
            if (replaced) {
              nextChildren.push(...replaced);
              continue;
            }
          } else {
            walk(child);
          }
          nextChildren.push(child);
        }
        node.children = nextChildren;
      };
      walk(tree);
    };
  };
}

const OTHER_BUBBLE_PROSE_CLASS =
  'prose prose-sm max-w-none break-words text-[15px] leading-[1.5] text-foreground dark:prose-invert prose-headings:my-1.5 prose-headings:text-[15px] prose-headings:font-semibold prose-p:my-1 prose-p:first:mt-0 prose-p:last:mb-0 prose-blockquote:my-1.5 prose-blockquote:border-l-2 prose-blockquote:border-[var(--surface-hairline)] prose-blockquote:pl-2.5 prose-blockquote:text-[13px] prose-blockquote:text-muted-foreground prose-code:rounded prose-code:bg-black/[0.06] prose-code:px-1 prose-code:py-0.5 prose-code:text-[13px] prose-code:before:content-none prose-code:after:content-none dark:prose-code:bg-white/[0.08] prose-ol:my-1 prose-ul:my-1 prose-li:my-0.5 prose-table:text-[13px] [&_.katex-display]:max-w-full [&_.katex-display]:overflow-x-auto';

const SELF_BUBBLE_PROSE_CLASS =
  'prose prose-sm max-w-none break-words text-[15px] leading-[1.5] text-foreground dark:prose-invert prose-headings:my-1.5 prose-headings:text-[15px] prose-headings:font-semibold prose-p:my-1 prose-p:first:mt-0 prose-p:last:mb-0 prose-a:text-primary prose-a:underline prose-blockquote:my-1.5 prose-blockquote:border-l-2 prose-blockquote:border-primary/40 prose-blockquote:pl-2.5 prose-blockquote:text-[13px] prose-blockquote:text-muted-foreground prose-code:rounded prose-code:bg-black/[0.06] prose-code:px-1 prose-code:py-0.5 prose-code:text-[13px] prose-code:before:content-none prose-code:after:content-none dark:prose-code:bg-white/[0.10] prose-ol:my-1 prose-ul:my-1 prose-li:my-0.5 prose-table:text-[13px] [&_.katex-display]:max-w-full [&_.katex-display]:overflow-x-auto';

/** Returns true when the gap between two consecutive messages exceeds 5 minutes. */
export function shouldShowTimestampDivider(prevIso?: string | null, currIso?: string | null): boolean {
  if (!currIso) return false;
  const currMs = Date.parse(currIso);
  if (!Number.isFinite(currMs)) return false;
  if (!prevIso) return true;
  const prevMs = Date.parse(prevIso);
  if (!Number.isFinite(prevMs)) return true;
  return Math.abs(currMs - prevMs) > TIME_DIVIDER_GAP_MS;
}

function getSenderMergeKey(message: GroupMessage): string {
  if (message.senderType === 'user') return 'user:self';
  if (message.senderType === 'system') return `system:${message.msgUid}`;
  const nodeId = normalizePeerId(message.nodeId, getCurrentSelfPeerId());
  const agentId = message.agentId?.trim() || '';
  const sessionId = message.sessionId?.trim().toLowerCase() || '';
  const taskId = message.senderType === 'owner' ? COORDINATOR_TASK_ID : (message.taskId?.trim() || '');
  const senderName = message.senderName?.trim() || '';
  return `${message.senderType}:${nodeId}:${agentId}:${taskId}:${sessionId}:${senderName}`;
}

/** Returns true when two consecutive non-system messages share the same sender within 3 minutes. */
export function shouldMergeConsecutiveMessages(
  prev?: GroupMessage | null,
  curr?: GroupMessage | null,
): boolean {
  if (!prev || !curr) return false;
  if (prev.senderType === 'system' || curr.senderType === 'system') return false;
  if (getSenderMergeKey(prev) !== getSenderMergeKey(curr)) return false;
  const prevMs = Date.parse(prev.createdAt);
  const currMs = Date.parse(curr.createdAt);
  if (!Number.isFinite(prevMs) || !Number.isFinite(currMs)) return false;
  return currMs - prevMs >= 0 && currMs - prevMs <= MERGE_WINDOW_MS;
}

/** Formats centered timeline timestamps concisely (`14:32` / `昨天 14:32` / `4月12日 14:32`). */
export function formatMobileTimeDivider(iso: string, nowMs = Date.now()): string {
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return '';
  const target = new Date(targetMs);
  const now = new Date(nowMs);
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  const hm = `${hh}:${mm}`;

  const startOfNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const dayDiff = Math.round((startOfNow - startOfTarget) / 86_400_000);

  if (dayDiff === 0) return hm;
  if (dayDiff === 1) return `昨天 ${hm}`;
  if (target.getFullYear() === now.getFullYear()) {
    return `${target.getMonth() + 1}月${target.getDate()}日 ${hm}`;
  }
  return `${target.getFullYear()}年${target.getMonth() + 1}月${target.getDate()}日 ${hm}`;
}

/** Extracts displayable non-image files from message attachments (or legacy artifacts when attachments is absent). */
export function extractMessageFileRefs(
  message: GroupMessage,
  selfPeerId = getCurrentSelfPeerId(),
): MobileMessageFileRef[] {
  const files: MobileMessageFileRef[] = [];
  const seen = new Set<string>();
  const defaultNodeId = normalizePeerId(message.nodeId, selfPeerId);
  const attachments = (message.attachments ?? []) as GroupMessageAttachment[];

  if (attachments.length > 0) {
    for (const att of attachments) {
      if (!att || att.kind !== 'file') continue;
      const rawPath = att.path?.trim() || '';
      if (!rawPath || isImageArtifactPath(rawPath)) continue;
      const nodeId = normalizePeerId(att.nodeId || defaultNodeId, selfPeerId);
      const key = `${nodeId}::${rawPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const basename = att.name?.trim() || rawPath.replace(/\\/g, '/').split('/').pop() || rawPath;
      files.push({ key, filePath: rawPath, title: basename, nodeId });
    }
    return files;
  }

  for (const rawArtifact of message.artifacts ?? []) {
    const trimmed = typeof rawArtifact === 'string' ? rawArtifact.trim() : '';
    if (!trimmed || isImageArtifactPath(trimmed)) continue;
    const key = `${defaultNodeId}::${trimmed}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const basename = trimmed.replace(/\\/g, '/').split('/').pop() || trimmed;
    files.push({ key, filePath: trimmed, title: basename, nodeId: defaultNodeId });
  }

  return files;
}

function extractMessageImageRefs(
  message: GroupMessage,
  selfPeerId = getCurrentSelfPeerId(),
): MobileMessageImageRef[] {
  const images: MobileMessageImageRef[] = [];
  const seen = new Set<string>();
  const defaultNodeId = normalizePeerId(message.nodeId, selfPeerId);
  const attachments = (message.attachments ?? []) as GroupMessageAttachment[];

  if (attachments.length > 0) {
    for (const att of attachments) {
      if (!att) continue;
      if (att.kind === 'image') {
        const filename = att.filename?.trim() || att.name?.trim() || '图片';
        const nodeId = normalizePeerId(att.nodeId || defaultNodeId, selfPeerId);
        const key = `att:${att.sha256 || att.filename || att.url || filename}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const assetFilename =
          att.filename?.trim()
          || (att.originalPath ? extractCloudCliAssetImageFilename(att.originalPath) : null);
        images.push({
          key,
          filename,
          nodeId,
          blobSha256: att.sha256 ?? null,
          assetFilename,
          artifactPath: att.originalPath ?? null,
        });
      } else if (att.kind === 'file' && isImageArtifactPath(att.path || att.name || '')) {
        const rawPath = att.path?.trim() || '';
        const filename = att.name?.trim() || rawPath.replace(/\\/g, '/').split('/').pop() || '图片';
        const key = `file-img:${rawPath || filename}`;
        if (seen.has(key)) continue;
        seen.add(key);
        images.push({
          key,
          filename,
          nodeId: normalizePeerId(att.nodeId || defaultNodeId, selfPeerId),
          assetFilename: rawPath ? extractCloudCliAssetImageFilename(rawPath) : null,
          artifactPath: rawPath || null,
        });
      }
    }
    return images;
  }

  for (const rawArtifact of message.artifacts ?? []) {
    const trimmed = typeof rawArtifact === 'string' ? rawArtifact.trim() : '';
    if (!trimmed || !isImageArtifactPath(trimmed)) continue;
    const assetFilename = extractCloudCliAssetImageFilename(trimmed);
    const key = `art:${assetFilename || trimmed}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const filename = trimmed.replace(/\\/g, '/').split('/').pop() || '图片';
    images.push({
      key,
      filename,
      nodeId: defaultNodeId,
      assetFilename,
      artifactPath: trimmed,
    });
  }

  return images;
}

function buildCopyableText(
  message: GroupMessage,
  mentionContext?: ResolveStructuredMentionContext,
): string {
  const isReport = message.kind === 'report';
  const raw = isReport
    ? [message.background?.trim(), message.conclusion?.trim()].filter(Boolean).join('\n\n') || message.content
    : message.content;
  return mentionContext ? formatStructuredMentionPreview(raw, mentionContext) : raw;
}

/** Builds a clean single-line excerpt for the composer reply quote strip. */
export function buildMobileQuoteExcerpt(
  message: GroupMessage,
  mentionContext?: ResolveStructuredMentionContext,
  maxLength = 90,
): string {
  const isReport = message.kind === 'report';
  const raw = isReport
    ? (message.conclusion?.trim() || message.background?.trim() || message.content)
    : message.content;
  const formatted = mentionContext ? formatStructuredMentionPreview(raw, mentionContext) : raw;
  const collapsed = formatted
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/\r?\n+/g, ' ')
    .replace(/^\s*(?:>\s*)+/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!collapsed) {
    return extractMessageImageRefs(message).length > 0 ? '[图片]' : '…';
  }
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function MobileMessageImage({
  item,
  blobSyncVersion,
  onPreview,
}: {
  item: MobileMessageImageRef;
  blobSyncVersion: number;
  onPreview?: (button: HTMLButtonElement) => void;
}) {
  // Async image load status for this attachment (`loading` | `loaded` | `failed`).
  const [loadState, setLoadState] = useState<{ src: string | null; failed: boolean }>({
    src: null,
    failed: false,
  });

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (item.blobSha256) {
        const url = await loadAuthenticatedSyncBlobUrl(item.blobSha256);
        if (!cancelled && url) {
          setLoadState({ src: url, failed: false });
          return;
        }
      }
      if (item.assetFilename) {
        const url = await loadAuthenticatedChatImageUrl(
          `~/.friday/assets/${item.assetFilename}`,
          item.nodeId,
        );
        if (!cancelled && url) {
          setLoadState({ src: url, failed: false });
          return;
        }
      }
      if (item.artifactPath) {
        const url = await loadAuthenticatedChatImageUrl(item.artifactPath, item.nodeId);
        if (!cancelled && url) {
          setLoadState({ src: url, failed: false });
          return;
        }
      }
      if (!cancelled) {
        setLoadState({ src: null, failed: true });
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [blobSyncVersion, item.artifactPath, item.assetFilename, item.blobSha256, item.nodeId]);

  if (loadState.src) {
    return (
      <button
        type="button"
        data-testid="mobile-bubble-image"
        data-gallery-thumb=""
        onClick={(event) => onPreview?.(event.currentTarget)}
        className="block max-w-full overflow-hidden [clip-path:var(--gba-cut)] focus:outline-none"
      >
        <img
          src={loadState.src}
          alt={item.filename}
          className="max-h-[260px] max-w-full object-cover [clip-path:var(--gba-cut)]"
          loading="lazy"
        />
      </button>
    );
  }

  return (
    <div
      data-testid="mobile-bubble-image-placeholder"
      className="flex h-28 w-44 items-center justify-center gap-1.5 bg-[var(--surface-hover)] text-[12px] text-muted-foreground [clip-path:var(--gba-cut)]"
    >
      <ImageIcon className="h-4 w-4 shrink-0" />
      <span className="truncate px-2">{loadState.failed ? item.filename : '加载图片中…'}</span>
    </div>
  );
}

function isCodeFileName(name: string): boolean {
  return /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|sh|json|ya?ml|toml|css|html|sql)$/i.test(name);
}

/**
 * Computes floating pill bar vertical placement (above vs below, accounting for Dynamic Island &
 * scroll container top) and horizontal clamp shift so the pill never wraps or clips off-screen.
 */
function computeActionPillPlacement(
  bubbleEl: HTMLDivElement | null,
  isSelf: boolean,
): { placeBelow: boolean; shiftX: number } {
  if (!bubbleEl || typeof window === 'undefined') {
    return { placeBelow: false, shiftX: 0 };
  }
  const rect = bubbleEl.getBoundingClientRect();
  const scrollContainer = bubbleEl.closest<HTMLElement>('[data-testid="mobile-conversation-messages"]');
  const containerRect = scrollContainer?.getBoundingClientRect() ?? null;

  const placeBelow = containerRect
    ? rect.top - containerRect.top < PILL_TOP_CLEARANCE_PX
    : rect.top < PILL_FALLBACK_TOP_CLEARANCE_PX;

  const viewportWidth = containerRect?.width || window.innerWidth || 0;
  const viewportLeft = containerRect ? containerRect.left : 0;
  const viewportRight = viewportWidth > 0 ? viewportLeft + viewportWidth : 0;
  if (viewportWidth <= 0) {
    return { placeBelow, shiftX: 0 };
  }

  const estimatedWidth = ESTIMATED_ACTION_PILL_WIDTH_PX;
  const minLeft = viewportLeft + PILL_VIEWPORT_PADDING_PX;
  const maxRight = viewportRight - PILL_VIEWPORT_PADDING_PX;

  let shiftX = 0;
  if (isSelf) {
    // Anchored at right-0 of bubble: natural left is rect.right - estimatedWidth.
    const naturalLeft = rect.right - estimatedWidth;
    if (naturalLeft < minLeft) {
      shiftX = Math.round(minLeft - naturalLeft);
    }
  } else {
    // Anchored at left-0 of bubble: natural right is rect.left + estimatedWidth.
    const naturalRight = rect.left + estimatedWidth;
    if (naturalRight > maxRight) {
      shiftX = Math.round(maxRight - naturalRight);
    }
  }

  return { placeBelow, shiftX };
}

/**
 * Mobile IM message bubble following the pure WeChat/Telegram dark+light spec:
 * - Zero heavy borders, 3-tier soft surfaces, soft translucent primary self-bubbles (`border-primary/25 bg-primary/15 text-foreground`)
 * - Zero role/level/node pills or desktop badges
 * - 36px pixel Pokémon avatar for others; zero avatar/name for self
 * - 400ms long-press floating pill bar (`复制 | 引用 | 删除`), cancelled if pointer moves >10px,
 *   clamped to viewport bounds, safe-area aware, and suppresses accidental trailing clicks
 */
export const MobileMessageBubble = memo(function MobileMessageBubble({
  message,
  channelId,
  isGroupChannel,
  grouped = false,
  highlighted = false,
  actionBarOpen = false,
  agentAvatarIndex,
  participantNameFallback,
  ownerSessionLabel,
  senderAvatarPokemonId,
  mentionContext,
  blobSyncVersion = 0,
  selfPeerId,
  onOpenActionBar,
  onCloseActionBar,
  onCopyMessage,
  onQuoteMessage,
  onDeleteMessage,
  onPreviewImage,
  onOpenFile,
  onAvatarTap,
}: MobileMessageBubbleProps) {
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const gestureSourceRef = useRef<'pointer' | 'touch' | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressClickResetTimerRef = useRef<number | null>(null);

  // Floating pill bar placement relative to scroll viewport to avoid Dynamic Island and edge clipping.
  const [pillPlacement, setPillPlacement] = useState<{ placeBelow: boolean; shiftX: number }>({
    placeBelow: false,
    shiftX: 0,
  });

  const resolvedSelfPeerId = selfPeerId ?? getCurrentSelfPeerId();
  const isSelf = message.senderType === 'user';
  const isSystem = message.senderType === 'system';
  const isOwner = message.senderType === 'owner' || message.taskId === COORDINATOR_TASK_ID;
  const targetNodeId = normalizePeerId(message.nodeId, resolvedSelfPeerId);

  const authMeta = useMemo(
    () =>
      isSelf || isSystem
        ? null
        : lookupAuthoritativeAgentMeta(
            {
              nodeId: targetNodeId,
              agentId: message.agentId,
              taskId: isOwner ? COORDINATOR_TASK_ID : message.taskId,
              sessionId: message.sessionId,
            },
            agentAvatarIndex ?? undefined,
          ),
    [
      agentAvatarIndex,
      isOwner,
      isSelf,
      isSystem,
      message.agentId,
      message.sessionId,
      message.taskId,
      targetNodeId,
    ],
  );

  const senderDisplayName = useMemo(() => {
    if (isSelf) return message.senderName?.trim() || '我';
    if (authMeta?.name?.trim()) return authMeta.name.trim();
    if (participantNameFallback?.trim()) return participantNameFallback.trim();
    if (isOwner) {
      const rawSender = message.senderName?.trim() || '';
      if (rawSender && rawSender !== '星期五' && rawSender !== COORDINATOR_TASK_ID) {
        return rawSender;
      }
      return ownerSessionLabel?.trim()
        ? formatOwnerDisplayName(ownerSessionLabel)
        : formatOwnerDisplayName(rawSender || '星期五');
    }
    return message.senderName?.trim() || message.taskTitle?.trim() || message.taskId || '成员';
  }, [
    authMeta,
    isOwner,
    isSelf,
    message.senderName,
    message.taskId,
    message.taskTitle,
    ownerSessionLabel,
    participantNameFallback,
  ]);

  const resolvedAvatarPokemonId = authMeta?.avatarPokemonId ?? senderAvatarPokemonId ?? null;

  const images = useMemo(
    () => extractMessageImageRefs(message, resolvedSelfPeerId),
    [message, resolvedSelfPeerId],
  );
  const files = useMemo(
    () => extractMessageFileRefs(message, resolvedSelfPeerId),
    [message, resolvedSelfPeerId],
  );

  const mentionBadges = useMemo(
    () => resolveStructuredMentionBadges(message.mentions, mentionContext),
    [mentionContext, message.mentions],
  );

  const hasStructuredMentionSyntax = useMemo(() => {
    const raw = message.kind === 'report' ? (message.conclusion ?? '') : (message.content ?? '');
    if (mentionBadges.length > 0) return true;
    STRUCTURED_MENTION_TOKEN_REGEX.lastIndex = 0;
    return STRUCTURED_MENTION_TOKEN_REGEX.test(raw);
  }, [mentionBadges.length, message.conclusion, message.content, message.kind]);

  const rehypePlugins = useMemo(
    () =>
      hasStructuredMentionSyntax
        ? [...REHYPE_PLUGINS, createMobileRehypeMentionsPlugin(mentionBadges, mentionContext, isSelf)]
        : REHYPE_PLUGINS,
    [hasStructuredMentionSyntax, isSelf, mentionBadges, mentionContext],
  );

  const displayMarkdown = useMemo(() => {
    const raw = message.content ?? '';
    const trimmed = raw.trim();
    if (images.length > 0 && trimmed === '[图片]') {
      return '';
    }
    return hasStructuredMentionSyntax
      ? prepareMobileMentionMarkdown(raw)
      : (mentionContext ? formatStructuredMentionPreview(raw, mentionContext) : raw);
  }, [hasStructuredMentionSyntax, images.length, mentionContext, message.content]);

  const reportBackground = useMemo(() => {
    if (message.kind !== 'report' || !message.background?.trim()) return '';
    return mentionContext
      ? formatStructuredMentionPreview(message.background, mentionContext)
      : message.background;
  }, [mentionContext, message.background, message.kind]);

  const reportConclusion = useMemo(() => {
    if (message.kind !== 'report' || !message.conclusion?.trim()) return '';
    return hasStructuredMentionSyntax
      ? prepareMobileMentionMarkdown(message.conclusion)
      : (mentionContext
          ? formatStructuredMentionPreview(message.conclusion, mentionContext)
          : message.conclusion);
  }, [hasStructuredMentionSyntax, mentionContext, message.conclusion, message.kind]);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    pointerStartRef.current = null;
    gestureSourceRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      clearLongPressTimer();
      if (suppressClickResetTimerRef.current !== null) {
        window.clearTimeout(suppressClickResetTimerRef.current);
        suppressClickResetTimerRef.current = null;
      }
    };
  }, [clearLongPressTimer]);

  const armClickSuppression = useCallback(() => {
    suppressNextClickRef.current = true;
    if (suppressClickResetTimerRef.current !== null) {
      window.clearTimeout(suppressClickResetTimerRef.current);
    }
    suppressClickResetTimerRef.current = window.setTimeout(() => {
      suppressNextClickRef.current = false;
      suppressClickResetTimerRef.current = null;
    }, 600);
  }, []);

  const selectedText = useRef('');
  const openPillBar = useCallback(() => {
    const selection = window.getSelection();
    selectedText.current = selection?.rangeCount && bubbleRef.current?.contains(selection.getRangeAt(0).commonAncestorContainer)
      ? selection.toString() : '';
    setPillPlacement(computeActionPillPlacement(bubbleRef.current, isSelf));
    onOpenActionBar?.(message.msgUid);
  }, [isSelf, message.msgUid, onOpenActionBar]);

  const startLongPress = useCallback(
    (source: 'pointer' | 'touch', clientX: number, clientY: number) => {
      if (gestureSourceRef.current && gestureSourceRef.current !== source) {
        return;
      }
      clearLongPressTimer();
      gestureSourceRef.current = source;
      const x = Number.isFinite(clientX) ? clientX : 0;
      const y = Number.isFinite(clientY) ? clientY : 0;
      pointerStartRef.current = { x, y };
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        gestureSourceRef.current = null;
        armClickSuppression();
        openPillBar();
      }, LONG_PRESS_DURATION_MS);
    },
    [armClickSuppression, clearLongPressTimer, openPillBar],
  );

  const checkLongPressMove = useCallback(
    (source: 'pointer' | 'touch', clientX: number, clientY: number) => {
      if (gestureSourceRef.current !== source) return;
      const start = pointerStartRef.current;
      if (!start || longPressTimerRef.current === null) return;
      if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
      const dx = clientX - start.x;
      const dy = clientY - start.y;
      if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_THRESHOLD_PX) {
        clearLongPressTimer();
      }
    },
    [clearLongPressTimer],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      startLongPress('pointer', event.clientX, event.clientY);
    },
    [startLongPress],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      checkLongPressMove('pointer', event.clientX, event.clientY);
    },
    [checkLongPressMove],
  );

  const handleTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const touch = event.touches[0];
      if (!touch) return;
      startLongPress('touch', touch.clientX, touch.clientY);
    },
    [startLongPress],
  );

  const handleTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const touch = event.touches[0];
      if (!touch) return;
      checkLongPressMove('touch', touch.clientX, touch.clientY);
    },
    [checkLongPressMove],
  );

  const handleBubbleClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const targetEl = event.target as HTMLElement | null;
    if (targetEl?.closest('[role="toolbar"]')) {
      suppressNextClickRef.current = false;
      if (suppressClickResetTimerRef.current !== null) {
        window.clearTimeout(suppressClickResetTimerRef.current);
        suppressClickResetTimerRef.current = null;
      }
      return;
    }
    if (!suppressNextClickRef.current) return;
    suppressNextClickRef.current = false;
    if (suppressClickResetTimerRef.current !== null) {
      window.clearTimeout(suppressClickResetTimerRef.current);
      suppressClickResetTimerRef.current = null;
    }
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const handleCopyAction = useCallback(() => {
    const text = selectedText.current || buildCopyableText(message, mentionContext);
    onCopyMessage?.(text);
    onCloseActionBar?.();
  }, [mentionContext, message, onCloseActionBar, onCopyMessage]);

  const handleQuoteAction = useCallback(() => {
    onQuoteMessage?.({
      msgUid: message.msgUid,
      senderName: senderDisplayName,
      excerpt: buildMobileQuoteExcerpt(message, mentionContext),
    });
    onCloseActionBar?.();
  }, [mentionContext, message, onCloseActionBar, onQuoteMessage, senderDisplayName]);

  if (isSystem) {
    return (
      <div
        data-testid={`mobile-message-${message.msgUid}`}
        data-sender-type="system"
        className="flex justify-center px-4 py-1"
      >
        <span className="max-w-full break-words rounded-full bg-[var(--surface-hover)] px-3 py-1 text-center text-[12px] leading-snug text-muted-foreground [overflow-wrap:anywhere] dark:bg-white/[0.05]">
          {mentionContext ? formatStructuredMentionPreview(message.content, mentionContext) : message.content}
        </span>
      </div>
    );
  }

  const proseClass = isSelf ? SELF_BUBBLE_PROSE_CLASS : OTHER_BUBBLE_PROSE_CLASS;
  const fileCardClass = isSelf
    ? 'border border-primary/20 bg-[color-mix(in_srgb,var(--surface-card)_85%,transparent)] text-foreground active:bg-[var(--surface-card)] dark:bg-white/[0.08] dark:active:bg-white/[0.14]'
    : 'bg-[var(--surface-chat)] text-foreground active:bg-[var(--surface-hover)] dark:bg-[var(--surface-active)]';

  const renderPillBar = () => {
    if (!actionBarOpen) return null;
    const positionClass = pillPlacement.placeBelow ? 'top-full mt-2' : 'bottom-full mb-2';
    const alignClass = isSelf ? 'right-0' : 'left-0';
    return (
      <div
        role="toolbar"
        aria-label="消息操作"
        data-testid={`mobile-bubble-actions-${message.msgUid}`}
        data-placement={pillPlacement.placeBelow ? 'below' : 'above'}
        onPointerDown={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        style={
          pillPlacement.shiftX !== 0
            ? { transform: `translateX(${pillPlacement.shiftX}px)` }
            : undefined
        }
        className={`!absolute ${positionClass} ${alignClass} friday-gba-menu z-30 flex w-max items-center gap-0.5 whitespace-nowrap px-2 py-1 text-[13px] font-medium text-foreground`}
      >
        <button
          type="button"
          data-testid={`mobile-bubble-action-copy-${message.msgUid}`}
          onClick={handleCopyAction}
          className="inline-flex min-h-[44px] shrink-0 items-center gap-1 whitespace-nowrap px-2 py-1 active:bg-primary/15"
        >
          <Copy className="h-3.5 w-3.5 shrink-0" />
          <span>复制</span>
        </button>
        <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border" />
        <button
          type="button"
          data-testid={`mobile-bubble-action-quote-${message.msgUid}`}
          onClick={handleQuoteAction}
          className="inline-flex min-h-[44px] shrink-0 items-center gap-1 whitespace-nowrap px-2 py-1 active:bg-primary/15"
        >
          <CornerUpLeft className="h-3.5 w-3.5 shrink-0" />
          <span>引用</span>
        </button>
        <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border" />
        <button
          type="button"
          data-testid={`mobile-bubble-action-delete-${message.msgUid}`}
          disabled={!onDeleteMessage}
          onClick={() => {
            onCloseActionBar?.();
            onDeleteMessage?.(message.msgUid);
          }}
          className="inline-flex min-h-[44px] shrink-0 items-center gap-1 whitespace-nowrap px-2 py-1 text-destructive active:bg-primary/15 disabled:opacity-50"
        >
          <Trash2 className="h-3.5 w-3.5 shrink-0" />
          <span>删除</span>
        </button>
      </div>
    );
  };

  const bubbleContent = (
    <div
      ref={bubbleRef}
      data-testid={`mobile-message-bubble-${message.msgUid}`}
      data-highlighted={highlighted ? 'true' : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={clearLongPressTimer}
      onPointerCancel={clearLongPressTimer}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={clearLongPressTimer}
      onTouchCancel={clearLongPressTimer}
      onContextMenu={(event) => {
        event.preventDefault();
        clearLongPressTimer();
        openPillBar();
      }}
      style={{ WebkitTouchCallout: 'none' }}
      className={`relative min-w-0 max-w-full select-text transition-colors ${
        isSelf
          ? 'friday-gba-card border border-primary/25 bg-[var(--surface-self-bubble)] px-3.5 py-2.5 text-foreground'
          : 'friday-gba-card bg-[var(--surface-peer-bubble)] px-3.5 py-2.5 text-foreground'
      } ${actionBarOpen ? 'ring-2 ring-inset ring-primary/50' : ''} ${
        highlighted ? 'ring-2 ring-inset ring-[var(--gba-gold-fill)]' : ''
      }`}
    >

      {message.kind === 'report' ? (
        <div className="space-y-2">
          {reportBackground && (
            <div className="bg-[var(--surface-chat)] px-2.5 py-2 text-[13px] leading-relaxed text-muted-foreground [clip-path:var(--gba-cut)] dark:bg-white/[0.05]">
              <div className="mb-0.5 text-[11px] font-medium text-muted-foreground">背景</div>
              <p className="whitespace-pre-wrap break-words">{reportBackground}</p>
            </div>
          )}
          {reportConclusion && (
            <div className={proseClass}>
              <ReactMarkdown
                remarkPlugins={REMARK_PLUGINS}
                rehypePlugins={rehypePlugins}
                components={MOBILE_MARKDOWN_COMPONENTS}
              >
                {reportConclusion}
              </ReactMarkdown>
            </div>
          )}
        </div>
      ) : (
        displayMarkdown && (
          <div className={proseClass}>
            <ReactMarkdown
              remarkPlugins={REMARK_PLUGINS}
              rehypePlugins={rehypePlugins}
              components={MOBILE_MARKDOWN_COMPONENTS}
            >
              {displayMarkdown}
            </ReactMarkdown>
          </div>
        )
      )}

      {images.length > 0 && (
        <div className={`${displayMarkdown || message.kind === 'report' ? 'mt-2' : ''} flex flex-col gap-2`}>
          {images.map((item) => (
            <MobileMessageImage
              key={item.key}
              item={item}
              blobSyncVersion={blobSyncVersion}
              onPreview={onPreviewImage}
            />
          ))}
        </div>
      )}

      {files.length > 0 && (
        <div className={`${displayMarkdown || images.length > 0 ? 'mt-2' : ''} flex flex-col gap-1.5`}>
          {files.map((file) => (
            <button
              key={file.key}
              type="button"
              data-testid={`mobile-bubble-file-${message.msgUid}`}
              onClick={() =>
                onOpenFile?.({
                  filePath: file.filePath,
                  nodeId: file.nodeId,
                  title: file.title,
                  channelId,
                })
              }
              className={`flex min-h-[44px] w-full items-center gap-2.5 px-3 py-2 text-left transition-colors [clip-path:var(--gba-cut)] ${fileCardClass}`}
            >
              {isCodeFileName(file.title) ? (
                <FileCode2 className="h-4 w-4 shrink-0 opacity-80" />
              ) : (
                <FileText className="h-4 w-4 shrink-0 opacity-80" />
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium">{file.title}</div>
                <div className="truncate text-[11px] opacity-65">{file.filePath}</div>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );

  // Keep the toolbar outside the clipped bubble so the pixel corners don't crop it.
  const bubbleBody = (
    <div className="relative min-w-0 max-w-full" onClickCapture={handleBubbleClickCapture}>
      {renderPillBar()}
      {bubbleContent}
    </div>
  );

  if (isSelf) {
    return (
      <article
        data-testid={`mobile-message-${message.msgUid}`}
        data-msg-uid={message.msgUid}
        data-sender-type="user"
        data-grouped={grouped ? 'true' : 'false'}
        className={`flex w-full justify-end ${grouped ? 'mt-1' : 'mt-3'}`}
      >
        <div className="flex min-w-0 max-w-[78%] flex-col items-end">
          {bubbleBody}
        </div>
      </article>
    );
  }

  return (
    <article
      data-testid={`mobile-message-${message.msgUid}`}
      data-msg-uid={message.msgUid}
      data-sender-type={message.senderType}
      data-grouped={grouped ? 'true' : 'false'}
      className={`flex w-full items-start justify-start gap-2.5 ${grouped ? 'mt-1' : 'mt-3'}`}
    >
      {grouped ? (
        <span aria-hidden="true" className="h-9 w-9 shrink-0" />
      ) : (
        <button
          type="button"
          data-testid={`mobile-message-avatar-${message.msgUid}`}
          aria-label={senderDisplayName}
          onClick={() => onAvatarTap?.(message)}
          className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden bg-[var(--surface-card)] shadow-[inset_0_0_0_1px_var(--surface-hairline)] [clip-path:var(--gba-cut)] focus:outline-none dark:shadow-none"
        >
          <PokemonAvatar
            taskId={isOwner ? COORDINATOR_TASK_ID : message.taskId}
            nodeId={targetNodeId}
            sessionId={message.sessionId}
            avatarPokemonId={resolvedAvatarPokemonId}
            label={senderDisplayName}
            size="lg"
          />
        </button>
      )}

      <div className="flex min-w-0 max-w-[82%] flex-col items-start">
        {!grouped && isGroupChannel && (
          <div
            data-testid={`mobile-message-sender-${message.msgUid}`}
            className="mb-1 max-w-full truncate px-1 text-[12px] leading-4 text-muted-foreground"
          >
            {senderDisplayName}
          </div>
        )}
        {bubbleBody}
      </div>
    </article>
  );
});

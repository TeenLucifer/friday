import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FileText, Image as ImageIcon, Loader2, Search, X } from 'lucide-react';

import {
  FRIDAY_GROUP_MESSAGE_DELETED_EVENT,
  type DeleteGroupMessageEventDetail,
} from '@/modules/group-chat/context/GroupChatContext';
import {
  extractChannelImageDescriptors,
  extractCloudCliAssetImageFilename,
  isImageArtifactPath,
  loadAuthenticatedAssetImageUrl,
  loadAuthenticatedChatImageUrl,
  loadAuthenticatedSyncBlobUrl,
  resolveLightboxGalleryFromDescriptors,
} from '@/modules/group-chat/chatImageAssets';
import {
  formatStructuredMentionPreview,
  type ResolveStructuredMentionContext,
} from '@/modules/group-chat/structuredMentions';
import { api } from '@/shared/api';
import { normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupMessage,
  GroupMessageAttachment,
  GroupMessageSearchKind,
  GroupMessageSearchPayload,
} from '@/shared/types';
import {
  applyTextSearchHighlights,
  clearTextSearchHighlights,
  collectTextSearchMatches,
  focusIfNotComposing,
  FridaySelect,
  ImageLightboxModal,
  ImeInput,
  isCssCustomHighlightSupported,
  PixelCloseIcon,
  type FridaySelectOption,
  type LightboxImageItem,
} from '@/shared/ui';

const SEARCH_DEBOUNCE_MS = 250;
const SEARCH_PAGE_LIMIT = 50;

export type SearchTimeRange = 'all' | '7d' | '30d';

export type SearchSenderOption = {
  value: string;
  label: string;
};

export type GroupChatSearchPanelProps = {
  open: boolean;
  /** When true, omits the standalone outer `<aside>` width/border and duplicate 52px header for embedding inside the unified right sidebar. */
  embedded?: boolean;
  channelId: string;
  channelTitle: string;
  initialQuery?: string;
  /** Monotonic trigger token incremented when Cmd/Ctrl+F or sidebar search requests focus. */
  focusToken?: number;
  senderOptions: readonly SearchSenderOption[];
  mentionContext?: ResolveStructuredMentionContext;
  onJumpToMessage: (msgUid: string) => void | Promise<unknown>;
  onClose: () => void;
};

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Splits `text` around case-insensitive matches of `keyword` and wraps matches in `<mark>`. */
export function renderHighlightedSnippet(text: string, keyword: string) {
  const trimmed = keyword.trim();
  if (!trimmed || !text) return text;
  const regex = new RegExp(`(${escapeRegExp(trimmed)})`, 'gi');
  const parts = text.split(regex);
  if (parts.length <= 1) return text;
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <mark
        key={index}
        data-testid="chat-search-highlight"
        className="rounded-xs bg-[#FDE8A6] px-0.5 text-foreground dark:bg-[#FFD16A]/30 dark:text-[#FFF4D8]"
      >
        {part}
      </mark>
    ) : (
      <span key={index}>{part}</span>
    ),
  );
}

function formatSearchTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const sameYear = d.getFullYear() === now.getFullYear();
  if (sameYear) {
    return `${d.getMonth() + 1}/${d.getDate()} ${time}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

function buildFromIso(range: SearchTimeRange): string | undefined {
  if (range === 'all') return undefined;
  const days = range === '7d' ? 7 : 30;
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

type SearchImageRef = {
  key: string;
  filename: string;
  nodeId: string;
  blobSha256?: string | null;
  assetFilename?: string | null;
  artifactPath?: string | null;
};

function extractMessageMediaRefs(message: GroupMessage): {
  images: SearchImageRef[];
  files: string[];
} {
  const images: SearchImageRef[] = [];
  const files: string[] = [];
  const seenKeys = new Set<string>();
  const nodeId = normalizePeerId(message.nodeId);
  const attachments = (message.attachments ?? []) as GroupMessageAttachment[];

  if (attachments.length > 0) {
    for (const att of attachments) {
      if (!att) continue;
      if (att.kind === 'image') {
        const filename = att.filename?.trim() || att.name?.trim() || '图片';
        const attNodeId = normalizePeerId(att.nodeId || nodeId);
        const key = `att:${att.sha256 || att.filename || att.url || filename}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          const assetFilename = att.filename?.trim()
            || (att.originalPath ? extractCloudCliAssetImageFilename(att.originalPath) : null);
          images.push({
            key,
            filename,
            nodeId: attNodeId,
            blobSha256: att.sha256 ?? null,
            assetFilename,
            artifactPath: att.originalPath ?? null,
          });
        }
      } else if (att.kind === 'file') {
        const filename = att.name?.trim() || att.path?.trim().split(/[\\/]/).pop() || '文件';
        if (isImageArtifactPath(att.path || filename)) {
          const key = `file-img:${att.path || filename}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            images.push({
              key,
              filename,
              nodeId: normalizePeerId(att.nodeId || nodeId),
              assetFilename: extractCloudCliAssetImageFilename(att.path),
              artifactPath: att.path,
            });
          }
        } else if (filename && !files.includes(filename)) {
          files.push(filename);
        }
      }
    }
    return { images, files };
  }

  for (const artifact of message.artifacts ?? []) {
    const trimmed = typeof artifact === 'string' ? artifact.trim() : '';
    if (!trimmed) continue;
    const normalized = trimmed.replace(/\\/g, '/');
    const basename = normalized.split('/').pop() || trimmed;
    if (isImageArtifactPath(trimmed)) {
      const assetFilename = extractCloudCliAssetImageFilename(trimmed);
      const key = `art:${assetFilename || trimmed}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        images.push({
          key,
          filename: basename,
          nodeId,
          assetFilename,
          artifactPath: trimmed,
        });
      }
    } else if (!files.includes(basename)) {
      files.push(basename);
    }
  }

  return { images, files };
}

function SearchImageThumbnail({
  item,
  msgUid,
  onPreview,
}: {
  item: SearchImageRef;
  msgUid: string;
  onPreview: (payload: { src: string; filename: string }) => void;
}) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (item.blobSha256) {
        const url = await loadAuthenticatedSyncBlobUrl(item.blobSha256);
        if (!cancelled && url) {
          setSrc(url);
          return;
        }
      }
      if (item.assetFilename) {
        const url = await loadAuthenticatedAssetImageUrl(item.assetFilename);
        if (!cancelled && url) {
          setSrc(url);
          return;
        }
      }
      if (item.artifactPath) {
        const url = await loadAuthenticatedChatImageUrl(item.artifactPath, item.nodeId);
        if (!cancelled && url) {
          setSrc(url);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [item.artifactPath, item.assetFilename, item.blobSha256, item.nodeId]);

  return (
    <button
      type="button"
      data-testid={`chat-search-thumb-${msgUid}`}
      title={`预览图片 ${item.filename}`}
      onClick={(event) => {
        event.stopPropagation();
        if (src) {
          onPreview({ src, filename: item.filename });
        }
      }}
      className="group relative flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-[var(--surface-active)] transition-opacity hover:opacity-90"
    >
      {src ? (
        <img
          src={src}
          alt={item.filename}
          className="h-full w-full object-cover transition-transform group-hover:scale-105"
        />
      ) : (
        <ImageIcon className="h-4 w-4 text-muted-foreground/75" />
      )}
    </button>
  );
}

function normalizeSearchResponse(payload: unknown): GroupMessageSearchPayload {
  const body =
    payload && typeof payload === 'object' && 'data' in payload && (payload as { data?: unknown }).data != null
      ? (payload as { data: unknown }).data
      : payload;
  const rec = (body && typeof body === 'object' ? body : {}) as Partial<GroupMessageSearchPayload>;
  return {
    ok: rec.ok ?? true,
    items: Array.isArray(rec.items) ? rec.items : [],
    total: typeof rec.total === 'number' && Number.isFinite(rec.total) ? rec.total : (Array.isArray(rec.items) ? rec.items.length : 0),
    hasMore: Boolean(rec.hasMore),
    channelSummary: Array.isArray(rec.channelSummary) ? rec.channelSummary : [],
  };
}

/** Right-side in-channel message history search drawer (250ms debounce, kind/sender/time filters, lightbox thumbnails, context jump). */
export const GroupChatSearchPanel = memo(function GroupChatSearchPanel({
  open,
  embedded = false,
  channelId,
  channelTitle,
  initialQuery = '',
  focusToken = 0,
  senderOptions,
  mentionContext,
  onJumpToMessage,
  onClose,
}: GroupChatSearchPanelProps) {
  const [queryText, setQueryText] = useState(initialQuery);
  const [kind, setKind] = useState<GroupMessageSearchKind>('all');
  const [sender, setSender] = useState<string>('');
  const [timeRange, setTimeRange] = useState<SearchTimeRange>('all');
  const [items, setItems] = useState<GroupMessage[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lightboxGallery, setLightboxGallery] = useState<{
    items: LightboxImageItem[];
    initialIndex: number;
    galleryKey: number;
  } | null>(null);
  const lightboxSeqRef = useRef(0);
  const lightboxUserNavigatedRef = useRef(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const resultsContainerRef = useRef<HTMLDivElement | null>(null);
  const searchSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const deletedMsgUidsRef = useRef<Set<string>>(new Set());
  const highlightOwnerId = `group-chat-search:${useId()}`;
  const useNativeHighlights = isCssCustomHighlightSupported();

  // Sync externally supplied initialQuery (e.g. from left sidebar global search) and focus input.
  useEffect(() => {
    if (!open) return;
    if (initialQuery) {
      setQueryText(initialQuery);
    }
    const timer = setTimeout(() => {
      if (focusIfNotComposing(inputRef.current, { preventScroll: true })) {
        inputRef.current?.select();
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [focusToken, initialQuery, open]);

  // Reset filters and query when channel changes; apply any incoming initialQuery cleanly.
  useEffect(() => {
    setQueryText(initialQuery);
    setKind('all');
    setSender('');
    setTimeRange('all');
    setItems([]);
    setTotal(0);
    setHasMore(false);
    setError(null);
  }, [channelId, initialQuery]);

  // Immediately prune deleted messages from open search results and remember deleted UIDs
  // so late-arriving pagination or in-flight search responses can never re-insert them.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleDeleted = (event: Event) => {
      const detail = (event as CustomEvent<DeleteGroupMessageEventDetail>).detail;
      const deletedUid = detail?.msgUid?.trim();
      if (!deletedUid) return;
      deletedMsgUidsRef.current.add(deletedUid);
      setItems((prev) => {
        const next = prev.filter((item) => item.msgUid !== deletedUid);
        if (next.length !== prev.length) {
          setTotal((prevTotal) => Math.max(0, prevTotal - (prev.length - next.length)));
        }
        return next;
      });
    };
    window.addEventListener(FRIDAY_GROUP_MESSAGE_DELETED_EVENT, handleDeleted);
    return () => {
      window.removeEventListener(FRIDAY_GROUP_MESSAGE_DELETED_EVENT, handleDeleted);
    };
  }, []);

  const executeSearch = useCallback(
    async (offset: number, append: boolean) => {
      const trimmed = queryText.trim();
      const canBrowse = Boolean(trimmed) || kind !== 'all' || Boolean(sender);
      if (!canBrowse) {
        abortRef.current?.abort();
        setItems([]);
        setTotal(0);
        setHasMore(false);
        setLoading(false);
        setLoadingMore(false);
        setError(null);
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++searchSeqRef.current;

      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const response = await api.groupChat.searchMessages(
          {
            q: trimmed || undefined,
            channelId,
            kind: kind === 'all' ? undefined : kind,
            sender: sender || undefined,
            from: buildFromIso(timeRange),
            limit: SEARCH_PAGE_LIMIT,
            offset,
          },
          { signal: controller.signal },
        );
        if (searchSeqRef.current !== seq) return;
        if (!response.ok) {
          setError(`搜索失败（HTTP ${response.status}）`);
          return;
        }
        const raw = await response.json().catch(() => null);
        if (searchSeqRef.current !== seq) return;
        const parsed = normalizeSearchResponse(raw);
        const deletedUids = deletedMsgUidsRef.current;
        const filteredIncoming = deletedUids.size > 0
          ? parsed.items.filter((item) => !deletedUids.has(item.msgUid))
          : parsed.items;
        const droppedDeletedCount = parsed.items.length - filteredIncoming.length;
        setItems((prev) => {
          if (!append) return filteredIncoming;
          const keptPrev = deletedUids.size > 0
            ? prev.filter((item) => !deletedUids.has(item.msgUid))
            : prev;
          const seen = new Set(keptPrev.map((item) => item.msgUid));
          const uniqueIncoming = filteredIncoming.filter((item) => !seen.has(item.msgUid));
          return [...keptPrev, ...uniqueIncoming];
        });
        setTotal(Math.max(0, parsed.total - droppedDeletedCount));
        setHasMore(parsed.hasMore);
      } catch (err) {
        if (searchSeqRef.current !== seq || (err instanceof Error && err.name === 'AbortError')) {
          return;
        }
        setError(err instanceof Error ? err.message : '搜索聊天记录失败');
      } finally {
        if (searchSeqRef.current === seq) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [channelId, kind, queryText, sender, timeRange],
  );

  // 250ms debounced search; allows empty keyword browsing when kind !== 'all' or sender is selected.
  useEffect(() => {
    if (!open) return;
    const trimmed = queryText.trim();
    const canBrowse = Boolean(trimmed) || kind !== 'all' || Boolean(sender);
    if (!canBrowse) {
      abortRef.current?.abort();
      searchSeqRef.current += 1;
      setItems([]);
      setTotal(0);
      setHasMore(false);
      setLoading(false);
      setError(null);
      return;
    }
    const timer = setTimeout(() => {
      void executeSearch(0, false);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [executeSearch, kind, open, queryText, sender]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // Register zero-DOM-mutation CSS.highlights across result snippets when supported by the browser.
  useLayoutEffect(() => {
    const trimmed = queryText.trim();
    if (
      !open
      || !useNativeHighlights
      || loading
      || Boolean(error)
      || !trimmed
      || items.length === 0
      || !resultsContainerRef.current
    ) {
      clearTextSearchHighlights(highlightOwnerId);
      return () => clearTextSearchHighlights(highlightOwnerId);
    }
    const snippetNodes = resultsContainerRef.current.querySelectorAll<HTMLElement>(
      '[data-chat-search-snippet="true"]',
    );
    const ranges: Range[] = [];
    for (const snippetNode of Array.from(snippetNodes)) {
      ranges.push(...collectTextSearchMatches(snippetNode, trimmed));
    }
    applyTextSearchHighlights({
      ownerId: highlightOwnerId,
      ranges,
    });
    return () => clearTextSearchHighlights(highlightOwnerId);
  }, [error, highlightOwnerId, items, loading, mentionContext, open, queryText, useNativeHighlights]);

  const uniqueSenders = useMemo(() => {
    const seen = new Set<string>();
    const list: SearchSenderOption[] = [];
    for (const opt of senderOptions) {
      const value = opt.value.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      list.push({ value, label: opt.label.trim() || value });
    }
    return list;
  }, [senderOptions]);

  const senderSelectOptions = useMemo<readonly FridaySelectOption[]>(
    () => [
      { value: '', label: '全部成员' },
      ...uniqueSenders.map((opt) => ({ value: opt.value, label: opt.label })),
    ],
    [uniqueSenders],
  );

  const handlePreviewSearchImage = useCallback(
    (clicked: { src: string; filename: string }) => {
      const seq = ++lightboxSeqRef.current;
      lightboxUserNavigatedRef.current = false;
      setLightboxGallery({
        items: [{ src: clicked.src, filename: clicked.filename }],
        initialIndex: 0,
        galleryKey: seq * 2,
      });
      const descriptors = extractChannelImageDescriptors(items);
      if (descriptors.length <= 1) return;
      void resolveLightboxGalleryFromDescriptors(descriptors, clicked).then((gallery) => {
        if (lightboxSeqRef.current !== seq || lightboxUserNavigatedRef.current) return;
        setLightboxGallery((prev) => (prev ? { ...gallery, galleryKey: seq * 2 + 1 } : null));
      });
    },
    [items],
  );

  if (!open) return null;

  const isDmChannel = channelId.startsWith('dm:');
  const trimmedQuery = queryText.trim();
  const hasActiveFilter = Boolean(trimmedQuery) || kind !== 'all' || Boolean(sender);

  const bodyContent = (
    <>
      {/* Search input & compact GBA toggle filters */}
      <div className="shrink-0 space-y-2 border-b border-[var(--surface-hairline)] px-3.5 py-2.5">
        <div className="friday-gba-input relative flex h-8 items-center">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/65" />
          <ImeInput
            ref={inputRef}
            type="text"
            data-testid="chat-search-input"
            aria-label="搜索当前会话历史消息"
            value={queryText}
            onValueChange={setQueryText}
            onEscape={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            }}
            placeholder="搜索记录…"
            className="h-full w-full bg-transparent pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none"
          />
          {queryText && (
            <button
              type="button"
              data-testid="chat-search-clear"
              aria-label="清空搜索词"
              onClick={() => {
                setQueryText('');
                focusIfNotComposing(inputRef.current, { preventScroll: true });
              }}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Toggle filter pills (click active pill again to clear back to 'all') */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'image', label: '图片' },
              { id: 'file', label: '文件' },
            ] as const
          ).map((tab) => {
            const active = kind === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`chat-search-kind-${tab.id}`}
                aria-pressed={active}
                onClick={() => setKind((prev) => (prev === tab.id ? 'all' : tab.id))}
                className={`px-2 py-0.5 text-[11px] font-medium transition-colors [clip-path:var(--gba-cut-sm)] ${
                  active
                    ? 'bg-[var(--gba-cta)] text-primary'
                    : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                }`}
              >
                {tab.label}
              </button>
            );
          })}

          {(
            [
              { id: '7d', label: '近 7 天' },
              { id: '30d', label: '近 30 天' },
            ] as const
          ).map((opt) => {
            const active = timeRange === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={`chat-search-range-${opt.id}`}
                aria-pressed={active}
                onClick={() => setTimeRange((prev) => (prev === opt.id ? 'all' : opt.id))}
                className={`px-2 py-0.5 text-[10px] transition-colors [clip-path:var(--gba-cut-sm)] ${
                  active
                    ? 'bg-[var(--gba-cta)] font-medium text-primary'
                    : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                }`}
              >
                {opt.label}
              </button>
            );
          })}

          {!isDmChannel && (
            <FridaySelect
              data-testid="chat-search-sender-select"
              ariaLabel="按发送人筛选"
              size="xs"
              value={sender}
              options={senderSelectOptions}
              onChange={setSender}
              className="max-w-[140px] border-0 bg-[var(--surface-bubble)] hover:bg-[var(--surface-hover)]"
            />
          )}
        </div>
      </div>

      {/* Results list */}
      <div
        ref={resultsContainerRef}
        data-testid="chat-search-results"
        data-highlight-mode={useNativeHighlights ? 'css-highlights' : 'mark-fallback'}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5"
      >
        {!hasActiveFilter ? (
          <div
            data-testid="chat-search-empty-prompt"
            className="flex h-24 items-center justify-center text-center text-xs text-muted-foreground"
          >
            <span>输入关键词搜索历史消息</span>
          </div>
        ) : loading ? (
          <div
            data-testid="chat-search-loading"
            className="flex h-28 items-center justify-center gap-1.5 text-xs text-muted-foreground"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>搜索中…</span>
          </div>
        ) : error ? (
          <div
            data-testid="chat-search-error"
            className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </div>
        ) : items.length === 0 ? (
          <div
            data-testid="chat-search-no-results"
            className="flex h-32 flex-col items-center justify-center gap-1 text-center text-xs text-muted-foreground"
          >
            <span>
              {trimmedQuery ? `未找到包含「${trimmedQuery}」的聊天记录` : '未找到符合筛选条件的聊天记录'}
            </span>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="text-[11px] text-muted-foreground/75" data-testid="chat-search-total">
              找到 {total} 条相关记录
            </div>

            {items.map((msg) => {
              const displayContent = mentionContext
                ? formatStructuredMentionPreview(msg.content, mentionContext)
                : msg.content;
              const { images, files } = extractMessageMediaRefs(msg);
              return (
                <div
                  key={msg.msgUid}
                  role="button"
                  tabIndex={0}
                  data-testid={`chat-search-item-${msg.msgUid}`}
                  onClick={() => void onJumpToMessage(msg.msgUid)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      void onJumpToMessage(msg.msgUid);
                    }
                  }}
                  className="group cursor-pointer bg-[var(--surface-bubble)] p-2.5 transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)]"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate font-medium text-foreground">
                      {msg.senderName || '成员'}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                      {formatSearchTime(msg.createdAt)}
                    </span>
                  </div>

                  <p
                    data-chat-search-snippet="true"
                    className="mt-1 line-clamp-3 break-words text-xs leading-relaxed text-foreground/90"
                  >
                    {useNativeHighlights
                      ? displayContent
                      : renderHighlightedSnippet(displayContent, trimmedQuery)}
                  </p>

                  {images.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {images.slice(0, 3).map((img) => (
                        <SearchImageThumbnail
                          key={img.key}
                          item={img}
                          msgUid={msg.msgUid}
                          onPreview={handlePreviewSearchImage}
                        />
                      ))}
                    </div>
                  )}

                  {files.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {files.slice(0, 3).map((filename) => (
                        <span
                          key={filename}
                          className="inline-flex max-w-full items-center gap-1 bg-[var(--surface-active)] px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground [clip-path:var(--gba-cut-sm)]"
                        >
                          <FileText className="h-2.5 w-2.5 shrink-0" />
                          <span className="truncate">{filename}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}

            {hasMore && (
              <button
                type="button"
                data-testid="chat-search-load-more"
                disabled={loadingMore}
                onClick={() => void executeSearch(items.length, true)}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--surface-bubble)] py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-50"
              >
                {loadingMore && <Loader2 className="h-3 w-3 animate-spin" />}
                <span>{loadingMore ? '加载中…' : '加载更多'}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {lightboxGallery && (
        <ImageLightboxModal
          key={lightboxGallery.galleryKey}
          items={lightboxGallery.items}
          initialIndex={lightboxGallery.initialIndex}
          onIndexChange={() => {
            lightboxUserNavigatedRef.current = true;
          }}
          onClose={() => {
            lightboxSeqRef.current += 1;
            setLightboxGallery(null);
          }}
        />
      )}
    </>
  );

  if (embedded) {
    return (
      <div
        data-testid="group-chat-search-panel"
        aria-label="查找聊天记录"
        className="flex min-h-0 flex-1 flex-col bg-[var(--surface-sidebar)] text-foreground"
      >
        {bodyContent}
      </div>
    );
  }

  return (
    <aside
      data-testid="group-chat-search-panel"
      aria-label="查找聊天记录"
      className="flex h-full w-[320px] max-w-full shrink-0 flex-col border-l border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] text-foreground"
    >
      {/* Header: strictly h-[52px] aligned with main GroupChatHeader */}
      <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-[var(--surface-hairline)] px-4">
        <div className="min-w-0">
          <h2 className="truncate text-[13px] font-semibold leading-tight text-foreground">查找聊天记录</h2>
          <p className="mt-0.5 truncate text-[11px] leading-tight text-muted-foreground/75">{channelTitle}</p>
        </div>
        <button
          type="button"
          data-testid="chat-search-close"
          aria-label="关闭查找面板"
          onClick={onClose}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
        >
          <PixelCloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>
      {bodyContent}
    </aside>
  );
});

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Image as ImageIcon, Loader2, LocateFixed, Search, X } from 'lucide-react';

import {
  extractCloudCliAssetImageFilename,
  isImageArtifactPath,
  loadAuthenticatedAssetImageUrl,
  loadAuthenticatedChatImageUrl,
  loadAuthenticatedSyncBlobUrl,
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
import { FridaySelect, ImageLightboxModal, PixelCloseIcon, type FridaySelectOption } from '@/shared/ui';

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
        className="rounded-xs bg-amber-300/70 px-0.5 text-foreground dark:bg-amber-400/35 dark:text-amber-100"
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

  for (const att of (message.attachments ?? []) as GroupMessageAttachment[]) {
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
  const [lightboxImage, setLightboxImage] = useState<{ src: string; filename: string } | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const searchSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  // Sync externally supplied initialQuery (e.g. from left sidebar global search) and focus input.
  useEffect(() => {
    if (!open) return;
    if (initialQuery) {
      setQueryText(initialQuery);
    }
    const timer = setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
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
        setItems((prev) => (append ? [...prev, ...parsed.items] : parsed.items));
        setTotal(parsed.total);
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

  if (!open) return null;

  const trimmedQuery = queryText.trim();
  const hasActiveFilter = Boolean(trimmedQuery) || kind !== 'all' || Boolean(sender);

  const bodyContent = (
    <>
      {/* Search input & compact borderless capsule filters */}
      <div className="shrink-0 space-y-2 border-b border-[var(--surface-hairline)] px-3.5 py-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/65" />
          <input
            ref={inputRef}
            type="text"
            data-testid="chat-search-input"
            aria-label="搜索当前会话历史消息"
            value={queryText}
            onChange={(event) => setQueryText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
              }
            }}
            placeholder="搜索关键词…"
            className="h-8 w-full rounded-full border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground/60 transition-colors focus:border-primary/45 focus:outline-none"
          />
          {queryText && (
            <button
              type="button"
              data-testid="chat-search-clear"
              aria-label="清空搜索词"
              onClick={() => {
                setQueryText('');
                inputRef.current?.focus();
              }}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Kind pills: 全部 / 图片 / 文件 */}
        <div className="flex items-center gap-1">
          {(
            [
              { id: 'all', label: '全部' },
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
                onClick={() => setKind(tab.id)}
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                  active
                    ? 'bg-primary/15 text-primary'
                    : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Sender & Time range compact borderless capsules */}
        <div className="flex flex-wrap items-center gap-1.5">
          <FridaySelect
            data-testid="chat-search-sender-select"
            ariaLabel="按发送人筛选"
            size="xs"
            value={sender}
            options={senderSelectOptions}
            onChange={setSender}
            className="max-w-[140px] rounded-full border-0 bg-[var(--surface-bubble)] hover:bg-[var(--surface-hover)]"
          />

          <div className="flex items-center gap-1">
            {(
              [
                { id: 'all', label: '全部时间' },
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
                  onClick={() => setTimeRange(opt.id)}
                  className={`rounded-full px-2 py-0.5 text-[10px] transition-colors ${
                    active
                      ? 'bg-primary/15 font-medium text-primary'
                      : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Results list */}
      <div data-testid="chat-search-results" className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {!hasActiveFilter ? (
          <div
            data-testid="chat-search-empty-prompt"
            className="flex h-36 flex-col items-center justify-center gap-1.5 text-center text-xs text-muted-foreground"
          >
            <Search className="h-5 w-5 text-muted-foreground/50" />
            <span>输入关键词或选择筛选条件查找历史消息</span>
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
                  className="group cursor-pointer rounded-xl bg-[var(--surface-bubble)] p-2.5 transition-colors hover:bg-[var(--surface-hover)]"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate font-medium text-foreground">
                      {msg.senderName || '成员'}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                      {formatSearchTime(msg.createdAt)}
                    </span>
                  </div>

                  <p className="mt-1 line-clamp-3 break-words text-xs leading-relaxed text-foreground/90">
                    {renderHighlightedSnippet(displayContent, trimmedQuery)}
                  </p>

                  {images.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {images.slice(0, 3).map((img) => (
                        <SearchImageThumbnail
                          key={img.key}
                          item={img}
                          msgUid={msg.msgUid}
                          onPreview={setLightboxImage}
                        />
                      ))}
                    </div>
                  )}

                  {files.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {files.slice(0, 3).map((filename) => (
                        <span
                          key={filename}
                          className="inline-flex max-w-full items-center gap-1 rounded-md bg-[var(--surface-active)] px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                        >
                          <FileText className="h-2.5 w-2.5 shrink-0" />
                          <span className="truncate">{filename}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="mt-1.5 flex items-center justify-end">
                    <span className="inline-flex items-center gap-1 text-[10px] font-medium text-primary/85 opacity-80 group-hover:opacity-100">
                      <LocateFixed className="h-3 w-3" />
                      <span>定位到上下文</span>
                    </span>
                  </div>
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

      {lightboxImage && (
        <ImageLightboxModal
          src={lightboxImage.src}
          filename={lightboxImage.filename}
          onClose={() => setLightboxImage(null)}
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

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, FileText, Image as ImageIcon, Search, X } from 'lucide-react';

import {
  FRIDAY_GROUP_MESSAGE_DELETED_EVENT,
  type DeleteGroupMessageEventDetail,
  extractCloudCliAssetImageFilename,
  formatStructuredMentionPreview,
  GroupChannelAvatar,
  isImageArtifactPath,
  loadAuthenticatedChatImageUrl,
  loadAuthenticatedSyncBlobUrl,
  renderHighlightedSnippet,
  resolveChannelDisplay,
  useGroupChat,
  type ResolveStructuredMentionContext,
  PixelBusyMatrix,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import { getCurrentSelfPeerId, normalizePeerId } from '@/shared/nodeRouting';
import type {
  GroupMessage,
  GroupMessageAttachment,
  GroupMessageSearchKind,
  GroupMessageSearchPayload,
} from '@/shared/types';
import { useMobileGallery } from '@/modules/mobile-chat/hooks/useMobileGallery';
import { ImageLightboxModal } from '@/shared/ui';

export type MobileChatSearchViewProps = {
  channelId?: string;
  onBack: () => void;
  onSelectHit: (channelId: string, msgUid?: string) => void;
  registerOverlayDismiss?: (dismiss: (() => void) | null) => void;
};

const SEARCH_DEBOUNCE_MS = 250;
const SEARCH_PAGE_LIMIT = 40;

type SearchTimeFilter = 'all' | '7d' | '30d';

type SearchImageRef = {
  key: string;
  filename: string;
  nodeId: string;
  blobSha256?: string | null;
  assetFilename?: string | null;
  artifactPath?: string | null;
};

function normalizeSearchResponse(payload: unknown): GroupMessageSearchPayload {
  const body =
    payload && typeof payload === 'object' && 'data' in payload && (payload as { data?: unknown }).data != null
      ? (payload as { data: unknown }).data
      : payload;
  const rec = (body && typeof body === 'object' ? body : {}) as Partial<GroupMessageSearchPayload>;
  const items = Array.isArray(rec.items) ? rec.items : [];
  return {
    ok: rec.ok ?? true,
    items,
    total: typeof rec.total === 'number' && Number.isFinite(rec.total) ? rec.total : items.length,
    hasMore: Boolean(rec.hasMore),
    channelSummary: Array.isArray(rec.channelSummary) ? rec.channelSummary : [],
  };
}

function getMessageDedupeKey(message: GroupMessage, fallbackChannelId?: string): string {
  const uid = message.msgUid?.trim();
  if (uid) return uid;
  return `${message.channelId || fallbackChannelId || 'group'}::${message.sortKey}`;
}

function mergeUniqueMessages(
  existing: readonly GroupMessage[],
  incoming: readonly GroupMessage[],
  fallbackChannelId?: string,
): GroupMessage[] {
  const seen = new Set(existing.map((item) => getMessageDedupeKey(item, fallbackChannelId)));
  const merged = [...existing];
  for (const item of incoming) {
    const key = getMessageDedupeKey(item, fallbackChannelId);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

function buildFromIso(range: SearchTimeFilter): string | undefined {
  if (range === 'all') return undefined;
  const days = range === '7d' ? 7 : 30;
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function formatHitTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `${hh}:${mm}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function extractHitMedia(
  message: GroupMessage,
  selfPeerId: string,
): { images: SearchImageRef[]; files: string[] } {
  const images: SearchImageRef[] = [];
  const files: string[] = [];
  const seen = new Set<string>();
  const nodeId = normalizePeerId(message.nodeId, selfPeerId);
  const attachments = (message.attachments ?? []) as GroupMessageAttachment[];

  if (attachments.length > 0) {
    for (const att of attachments) {
      if (!att) continue;
      if (att.kind === 'image') {
        const filename = att.filename?.trim() || att.name?.trim() || '图片';
        const key = `att:${att.sha256 || att.filename || att.url || filename}`;
        if (seen.has(key)) continue;
        seen.add(key);
        images.push({
          key,
          filename,
          nodeId: normalizePeerId(att.nodeId || nodeId, selfPeerId),
          blobSha256: att.sha256 ?? null,
          assetFilename:
            att.filename?.trim()
            || (att.originalPath ? extractCloudCliAssetImageFilename(att.originalPath) : null),
          artifactPath: att.originalPath ?? null,
        });
      } else if (att.kind === 'file') {
        const name = att.name?.trim() || att.path?.trim().split(/[\\/]/).pop() || '文件';
        if (isImageArtifactPath(att.path || name)) {
          const key = `fimg:${att.path || name}`;
          if (!seen.has(key)) {
            seen.add(key);
            images.push({
              key,
              filename: name,
              nodeId: normalizePeerId(att.nodeId || nodeId, selfPeerId),
              assetFilename: extractCloudCliAssetImageFilename(att.path),
              artifactPath: att.path,
            });
          }
        } else if (!files.includes(name)) {
          files.push(name);
        }
      }
    }
    return { images, files };
  }

  for (const raw of message.artifacts ?? []) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const base = trimmed.replace(/\\/g, '/').split('/').pop() || trimmed;
    if (isImageArtifactPath(trimmed)) {
      const assetFilename = extractCloudCliAssetImageFilename(trimmed);
      const key = `art:${assetFilename || trimmed}`;
      if (!seen.has(key)) {
        seen.add(key);
        images.push({ key, filename: base, nodeId, assetFilename, artifactPath: trimmed });
      }
    } else if (!files.includes(base)) {
      files.push(base);
    }
  }

  return { images, files };
}

function SearchThumb({
  item,
  onPreview,
}: {
  item: SearchImageRef;
  onPreview: (button: HTMLButtonElement) => void;
}) {
  // Resolved authenticated object URL for this thumbnail preview.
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
        const url = await loadAuthenticatedChatImageUrl(
          `~/.friday/assets/${item.assetFilename}`,
          item.nodeId,
        );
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
      onClick={(event) => {
        event.stopPropagation();
        if (src) onPreview(event.currentTarget);
      }}
      data-gallery-thumb=""
      className="friday-gba-card flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden bg-[var(--surface-hover)] dark:bg-[var(--surface-active)]"
    >
      {src ? (
        <img src={src} alt={item.filename} className="h-full w-full object-cover" />
      ) : (
        <ImageIcon className="h-4 w-4 text-muted-foreground" />
      )}
    </button>
  );
}

/**
 * Full-screen mobile search view supporting both in-channel (`channelId` set)
 * and global cross-channel + contact search (`channelId` omitted):
 * - >=16px (`text-base`) borderless search input (no iOS Safari focus zoom)
 * - 250ms debounced backend `api.groupChat.searchMessages` with `全部`/`图片`/`文件` & time filters
 * - Abortable pagination with `msgUid` deduplication, keyword highlighting, image lightbox (with back-key dismiss), and `onSelectHit`
 */
export const MobileChatSearchView = memo(function MobileChatSearchView({
  channelId,
  onBack,
  onSelectHit,
  registerOverlayDismiss,
}: MobileChatSearchViewProps) {
  const { channels, members, memberNodes, agentAvatarIndex } = useGroupChat();
  const { selfPeerId: ctxSelfPeerId } = useNodes();
  const selfPeerId = ctxSelfPeerId || getCurrentSelfPeerId();

  // Current search keyword input value.
  const [queryText, setQueryText] = useState('');
  // Selected attachment/message kind filter pill.
  const [kind, setKind] = useState<GroupMessageSearchKind>('all');
  // Selected time range filter pill.
  const [timeRange, setTimeRange] = useState<SearchTimeFilter>('all');
  // Rows and count must change together when a deletion is delivered twice (HTTP + WS).
  const [{ items, total }, setResults] = useState<{ items: GroupMessage[]; total: number }>({
    items: [],
    total: 0,
  });
  // Retain deletions for this search view so a late page cannot restore a removed hit.
  const deletedHits = useRef(new Set<string>());
  // True when more paginated search results exist on the server.
  const [hasMore, setHasMore] = useState(false);
  // True while the primary search request is in flight.
  const [isLoading, setIsLoading] = useState(false);
  // True while a paginated "load more" request is in flight.
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  // Error text when the search request fails.
  const [error, setError] = useState<string | null>(null);
  const { gallery, openGallery, closeGallery } = useMobileGallery();

  const inputRef = useRef<HTMLInputElement | null>(null);
  const requestSeqRef = useRef(0);
  const activeFetchControllerRef = useRef<AbortController | null>(null);

  const isGlobalMode = !channelId;

  useEffect(() => {
    const handleDeleted = (event: Event) => {
      const detail = (event as CustomEvent<DeleteGroupMessageEventDetail>).detail;
      if (!detail?.msgUid || (channelId && channelId !== detail.channelId)) return;
      const key = detail.channelId + '::' + detail.msgUid;
      if (deletedHits.current.has(key)) return;
      deletedHits.current.add(key);
      setResults((prev) => {
        const remaining = prev.items.filter((msg) =>
          msg.msgUid !== detail.msgUid || (msg.channelId || channelId || 'group') !== detail.channelId,
        );
        if (remaining.length === prev.items.length) return prev;
        return { items: remaining, total: Math.max(0, prev.total - 1) };
      });
    };
    window.addEventListener(FRIDAY_GROUP_MESSAGE_DELETED_EVENT, handleDeleted);
    return () => window.removeEventListener(FRIDAY_GROUP_MESSAGE_DELETED_EVENT, handleDeleted);
  }, [channelId]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Register lightbox overlay dismiss handler for hardware/browser back key (M-P1-2).
  useEffect(() => {
    if (!registerOverlayDismiss) return undefined;
    if (gallery) {
      registerOverlayDismiss(closeGallery);
    } else {
      registerOverlayDismiss(null);
    }
    return () => {
      registerOverlayDismiss(null);
    };
  }, [closeGallery, gallery, registerOverlayDismiss]);

  // Abort any in-flight search or pagination request on unmount.
  useEffect(() => {
    return () => {
      activeFetchControllerRef.current?.abort();
      activeFetchControllerRef.current = null;
    };
  }, []);

  const channelTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ch of channels) {
      map.set(ch.id, resolveChannelDisplay(ch, agentAvatarIndex).title);
    }
    return map;
  }, [agentAvatarIndex, channels]);

  const mentionContext = useMemo<ResolveStructuredMentionContext>(
    () => ({
      members,
      nodes: memberNodes,
      agentAvatarIndex,
    }),
    [agentAvatarIndex, memberNodes, members],
  );

  // Client-side matched channels/contacts in global search mode.
  const matchedChannels = useMemo(() => {
    if (!isGlobalMode || kind !== 'all') return [];
    const needle = queryText.trim().toLowerCase();
    if (!needle) return [];
    return channels
      .filter((ch) => {
        const display = resolveChannelDisplay(ch, agentAvatarIndex);
        if (display.title.toLowerCase().includes(needle)) return true;
        if (ch.title?.toLowerCase().includes(needle)) return true;
        return ch.participants.some(
          (p) =>
            p.label?.toLowerCase().includes(needle)
            || p.taskTitle?.toLowerCase().includes(needle),
        );
      })
      .slice(0, 6);
  }, [agentAvatarIndex, channels, isGlobalMode, kind, queryText]);

  // Align with desktop GroupChatSearchPanel & server group-chat.service.ts:
  // timeRange alone cannot be queried without a keyword or media filter (otherwise HTTP 400 INVALID_SEARCH_QUERY).
  const shouldQueryMessages =
    queryText.trim().length > 0 || kind !== 'all';

  const runSearch = useCallback(
    async (offset: number, append: boolean) => {
      if (queryText.trim().length === 0 && kind === 'all') return;
      activeFetchControllerRef.current?.abort();
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      activeFetchControllerRef.current = controller;

      const seq = ++requestSeqRef.current;
      if (append) {
        setIsLoadingMore(true);
      } else {
        setIsLoading(true);
        setError(null);
      }

      try {
        const response = await api.groupChat.searchMessages(
          {
            q: queryText.trim() || undefined,
            channelId: channelId || undefined,
            kind,
            from: buildFromIso(timeRange),
            limit: SEARCH_PAGE_LIMIT,
            offset,
          },
          controller ? { signal: controller.signal } : undefined,
        );
        if (seq !== requestSeqRef.current || controller?.signal.aborted) return;
        if (!response.ok) {
          setError('搜索失败，请稍后重试');
          return;
        }
        const payload = await response.json().catch(() => null);
        if (seq !== requestSeqRef.current || controller?.signal.aborted) return;
        const normalized = normalizeSearchResponse(payload);
        const hits = normalized.items.filter((msg) =>
          !deletedHits.current.has((msg.channelId || channelId || 'group') + '::' + msg.msgUid),
        );
        const removed = normalized.items.length - hits.length;
        setResults((prev) => ({
          items: mergeUniqueMessages(append ? prev.items : [], hits, channelId),
          total: Math.max(0, normalized.total - removed),
        }));
        setHasMore(normalized.hasMore);
      } catch (err) {
        if (controller?.signal.aborted || seq !== requestSeqRef.current) return;
        setError(err instanceof Error ? err.message : '搜索失败');
      } finally {
        if (seq === requestSeqRef.current) {
          setIsLoading(false);
          setIsLoadingMore(false);
        }
      }
    },
    [channelId, kind, queryText, timeRange],
  );

  const clearSearchResults = useCallback(() => {
    setResults({ items: [], total: 0 });
    setHasMore(false);
    setIsLoading(false);
    setIsLoadingMore(false);
    setError(null);
  }, []);

  useEffect(() => {
    if (!shouldQueryMessages) {
      activeFetchControllerRef.current?.abort();
      activeFetchControllerRef.current = null;
      requestSeqRef.current += 1;
      return undefined;
    }

    const timer = window.setTimeout(() => {
      void runSearch(0, false);
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      activeFetchControllerRef.current?.abort();
    };
  }, [runSearch, shouldQueryMessages]);

  const displayedItems = shouldQueryMessages ? items : [];
  const displayedTotal = shouldQueryMessages ? total : 0;
  const displayedHasMore = shouldQueryMessages && hasMore;
  const displayedLoading = shouldQueryMessages && isLoading;
  const displayedError = shouldQueryMessages ? error : null;

  const placeholder = channelId ? '搜索聊天记录…' : '搜索…';

  return (
    <div
      data-testid="mobile-chat-search-view"
      data-mobile-gallery=""
      className="flex h-full w-full flex-col overflow-hidden bg-[var(--surface-chat)] text-foreground"
    >
      {/* Topbar with borderless search pill */}
      <header
        data-testid="mobile-chat-search-topbar"
        className="shrink-0 border-b border-[var(--surface-divider)] bg-[var(--surface-card)] pb-2.5 dark:border-transparent"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        <div className="flex h-12 items-center gap-1.5 pl-1 pr-3">
          <button
            type="button"
            data-testid="mobile-chat-search-back"
            aria-label="返回"
            onClick={onBack}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-foreground active:bg-[var(--surface-hover)]"
          >
            <ChevronLeft className="h-6 w-6" />
          </button>

          <div className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-full bg-[var(--surface-hover)] px-3.5">
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
            <input
              ref={inputRef}
              type="search"
              data-testid="mobile-chat-search-input"
              value={queryText}
              onChange={(event) => {
                const next = event.target.value;
                setQueryText(next);
                if (next.trim().length === 0 && kind === 'all') {
                  clearSearchResults();
                }
              }}
              placeholder={placeholder}
              className="min-w-0 flex-1 bg-transparent text-[16px] leading-6 text-foreground placeholder:text-[16px] placeholder:text-[var(--text-placeholder)] focus:outline-none"
            />
            {queryText && (
              <button
                type="button"
                data-testid="mobile-chat-search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setQueryText('');
                  if (kind === 'all') {
                    clearSearchResults();
                  }
                  inputRef.current?.focus();
                }}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/10 text-muted-foreground dark:bg-white/10"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Media & time filter pills */}
        <div className="mt-1 grid grid-cols-4 gap-1 px-3">
          {([
            { id: 'image', label: '图片' },
            { id: 'file', label: '文件' },
          ] as const).map((pill) => {
            const active = kind === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                data-testid={`mobile-search-kind-${pill.id}`}
                aria-pressed={active}
                onClick={() => {
                  const nextKind = active ? 'all' : pill.id;
                  setKind(nextKind);
                  if (nextKind === 'all' && queryText.trim().length === 0) {
                    clearSearchResults();
                  }
                }}
                className={`min-h-[44px] min-w-0 whitespace-nowrap px-1 text-[13px] font-medium transition-colors ${
                  active
                    ? 'friday-gba-btn-primary bg-primary text-primary-foreground'
                    : 'friday-gba-btn-secondary bg-[var(--surface-hover)] text-muted-foreground'
                }`}
              >
                {pill.label}
              </button>
            );
          })}

          {([
            { id: '7d', label: '近 7 天' },
            { id: '30d', label: '近 30 天' },
          ] as const).map((pill) => {
            const active = timeRange === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                data-testid={`mobile-search-time-${pill.id}`}
                aria-pressed={active}
                onClick={() => setTimeRange(active ? 'all' : pill.id)}
                className={`friday-gba-btn-secondary min-h-[44px] min-w-0 whitespace-nowrap px-1 text-[13px] font-medium transition-colors ${
                  active
                    ? 'bg-[var(--gba-cta)] text-[var(--gba-blue)]'
                    : 'bg-[var(--surface-hover)] text-muted-foreground'
                }`}
              >
                {pill.label}
              </button>
            );
          })}
        </div>
      </header>

      {/* Search results body */}
      <div
        className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3"
        style={{ paddingBottom: 'max(20px, env(safe-area-inset-bottom))' }}
      >
        {!shouldQueryMessages ? (
          <div
            data-testid="mobile-search-prompt"
            className="flex flex-col items-center justify-center py-16 text-center text-[13px] text-muted-foreground"
          >
            <Search className="mb-2.5 h-8 w-8 opacity-40" />
            <p>输入关键词，或选择「图片」「文件」快速筛选</p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {/* Matched channels section (global search) */}
            {matchedChannels.length > 0 && (
              <section data-testid="mobile-search-channels-section">
                <div className="mb-1.5 px-1 text-[12px] font-medium text-muted-foreground">会话</div>
                <div className="friday-gba-card overflow-hidden bg-[var(--surface-card)]">
                  {matchedChannels.map((ch, idx) => {
                    const display = resolveChannelDisplay(ch, agentAvatarIndex);
                    return (
                      <div key={ch.id}>
                        {idx > 0 && <div className="mx-4 h-px bg-[var(--surface-divider)]" />}
                        <button
                          type="button"
                          data-testid={`mobile-search-channel-hit-${ch.id}`}
                          onClick={() => onSelectHit(ch.id)}
                          className="flex min-h-[56px] w-full items-center gap-3 px-3.5 py-2.5 text-left active:bg-[var(--surface-hover)]"
                        >
                          <GroupChannelAvatar
                            channel={ch}
                            agentAvatarIndex={agentAvatarIndex}
                            size="lg"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[15px] font-medium">
                              {renderHighlightedSnippet(display.title, queryText)}
                            </div>
                            {ch.lastMessagePreview && (
                              <div className="truncate text-[12px] text-muted-foreground">
                                {ch.lastMessagePreview}
                              </div>
                            )}
                          </div>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Message hits section */}
            <section data-testid="mobile-search-messages-section">
              <div className="mb-1.5 flex items-center justify-between px-1 text-[12px] font-medium text-muted-foreground">
                <span>聊天记录</span>
                {!displayedLoading && displayedTotal > 0 && <span>共 {displayedTotal} 条</span>}
              </div>

              {displayedLoading ? (
                <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-muted-foreground">
                  <PixelBusyMatrix className="h-4 w-4" />
                  <span>搜索中…</span>
                </div>
              ) : displayedError ? (
                <div className="friday-gba-card bg-[var(--surface-card)] px-4 py-8 text-center text-[13px] text-destructive">
                  {displayedError}
                </div>
              ) : displayedItems.length === 0 && !displayedHasMore ? (
                <div
                  data-testid="mobile-search-empty"
                  className="friday-gba-card bg-[var(--surface-card)] px-4 py-10 text-center text-[13px] text-muted-foreground"
                >
                  无匹配消息
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {displayedItems.map((msg) => {
                    const hitChannelId = msg.channelId || channelId || 'group';
                    const channelLabel = channelTitleById.get(hitChannelId) || hitChannelId;
                    const snippet = formatStructuredMentionPreview(
                      msg.kind === 'report'
                        ? (msg.conclusion?.trim() || msg.background?.trim() || msg.content)
                        : msg.content,
                      mentionContext,
                    );
                    const { images, files } = extractHitMedia(msg, selfPeerId);

                    return (
                      <div
                        key={getMessageDedupeKey(msg, hitChannelId)}
                        data-media-channel={hitChannelId}
                        role="button"
                        tabIndex={0}
                        data-testid={`mobile-search-hit-${msg.msgUid}`}
                        onClick={() => onSelectHit(hitChannelId, msg.msgUid)}
                        onKeyDown={(event) => {
                          if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                            event.preventDefault();
                            onSelectHit(hitChannelId, msg.msgUid);
                          }
                        }}
                        className="friday-gba-card cursor-pointer bg-[var(--surface-card)] px-3.5 py-3 text-left transition-colors active:bg-[var(--surface-hover)]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-[13px] font-semibold text-foreground">
                              {msg.senderName || '成员'}
                            </span>
                            {isGlobalMode && (
                              <span className="truncate rounded-full bg-[var(--surface-hover)] px-2 py-0.5 text-[11px] text-muted-foreground">
                                {channelLabel}
                              </span>
                            )}
                          </div>
                          <time className="shrink-0 text-[11px] text-muted-foreground">
                            {formatHitTime(msg.createdAt)}
                          </time>
                        </div>

                        {snippet && (
                          <p className="mt-1 line-clamp-3 break-words text-[14px] leading-snug text-muted-foreground">
                            {renderHighlightedSnippet(snippet, queryText)}
                          </p>
                        )}

                        {images.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {images.map((img) => (
                              <SearchThumb
                                key={img.key}
                                item={img}
                                onPreview={openGallery}
                              />
                            ))}
                          </div>
                        )}

                        {files.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {files.slice(0, 3).map((name) => (
                              <span
                                key={name}
                                className="inline-flex max-w-full items-center gap-1 rounded-lg bg-[var(--surface-chat)] px-2 py-1 text-[12px] text-muted-foreground dark:bg-[var(--surface-hover)]"
                              >
                                <FileText className="h-3.5 w-3.5 shrink-0" />
                                <span className="truncate">{renderHighlightedSnippet(name, queryText)}</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {displayedHasMore && (
                    <button
                      type="button"
                      data-testid="mobile-search-load-more"
                      disabled={isLoadingMore}
                      onClick={() => void runSearch(displayedItems.length, true)}
                      className="friday-gba-card mt-1 flex min-h-[44px] w-full items-center justify-center gap-1.5 bg-[var(--surface-card)] text-[14px] font-medium text-[var(--gba-blue)] active:bg-[var(--surface-hover)] disabled:opacity-50"
                    >
                      {isLoadingMore ? (
                        <>
                          <PixelBusyMatrix className="h-4 w-4" />
                          <span>加载中…</span>
                        </>
                      ) : (
                        <span>加载更多</span>
                      )}
                    </button>
                  )}
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {gallery && (
        <ImageLightboxModal
          items={gallery.items}
          initialIndex={gallery.initialIndex}
          onClose={closeGallery}
        />
      )}
    </div>
  );
});

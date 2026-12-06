import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Link2,
  MessageSquare,
  RefreshCw,
  Settings2,
  Unlink,
} from 'lucide-react';

import { useImBridgeOptional } from '@/modules/im-bridge/ImBridgeContext';
import { PixelBusyMatrix } from '@/shared/ui';
import type { FeishuChatSummary, GroupChannelSummary, ImSyncMode } from '@/shared/types';

export type FeishuChannelSyncButtonProps = {
  channel: GroupChannelSummary;
  onOpenImSettings?: () => void;
};

/** Compact chat-header button + popover for 1-click Feishu group/DM creation, existing chat binding, sync mode toggle, and unbinding. */
export function FeishuChannelSyncButton({
  channel,
  onOpenImSettings,
}: FeishuChannelSyncButtonProps) {
  const imBridge = useImBridgeOptional();
  const [open, setOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [existingOpen, setExistingOpen] = useState(false);
  const [loadingChats, setLoadingChats] = useState(false);
  const [chats, setChats] = useState<FeishuChatSummary[]>([]);
  const [chatsLoaded, setChatsLoaded] = useState(false);
  const [chatFilter, setChatFilter] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  const binding = imBridge?.bindingsByChannelId.get(channel.id) ?? null;
  const isBridgeEnabled = Boolean(imBridge?.status?.config?.enabled);
  const defaultSyncMode: ImSyncMode = imBridge?.status?.config?.defaultSyncMode ?? 'all';
  const isDm = channel.kind === 'dm';

  useEffect(() => {
    setOpen(false);
    setExistingOpen(false);
    setActionError(null);
    setChatFilter('');
  }, [channel.id]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const loadExistingChats = useCallback(async () => {
    if (!imBridge) return;
    setLoadingChats(true);
    setActionError(null);
    try {
      const list = await imBridge.listChats();
      setChats(list);
      setChatsLoaded(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '拉取飞书群列表失败');
    } finally {
      setLoadingChats(false);
    }
  }, [imBridge]);

  if (!imBridge) {
    return null;
  }

  const handleToggleExisting = () => {
    const next = !existingOpen;
    setExistingOpen(next);
    if (next && !chatsLoaded && !loadingChats) {
      void loadExistingChats();
    }
  };

  const handleSyncChannel = async () => {
    setBusyAction('sync');
    setActionError(null);
    try {
      await imBridge.syncChannel({
        fridayChannelId: channel.id,
        syncMode: defaultSyncMode,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '同步到飞书失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleBindExistingChat = async (chat: FeishuChatSummary) => {
    setBusyAction(`bind:${chat.chatId}`);
    setActionError(null);
    try {
      await imBridge.createBinding({
        fridayChannelId: channel.id,
        fridayChannelTitle: channel.title,
        fridayChannelKind: channel.kind,
        externalChatId: chat.chatId,
        externalChatName: chat.name,
        syncMode: defaultSyncMode,
        enabled: true,
      });
      setExistingOpen(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '绑定已有飞书群失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleChangeSyncMode = async (mode: ImSyncMode) => {
    if (!binding || binding.syncMode === mode) return;
    setBusyAction(`mode:${mode}`);
    setActionError(null);
    try {
      await imBridge.updateBinding(binding.id, { syncMode: mode });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '切换推送模式失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnbind = async () => {
    if (!binding) return;
    setBusyAction('unbind');
    setActionError(null);
    try {
      await imBridge.deleteBinding(binding.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '解除绑定失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenSettings = () => {
    setOpen(false);
    onOpenImSettings?.();
  };

  const filteredChats = chatFilter.trim()
    ? chats.filter(
        (chat) =>
          chat.name.toLowerCase().includes(chatFilter.trim().toLowerCase())
          || chat.chatId.toLowerCase().includes(chatFilter.trim().toLowerCase()),
      )
    : chats;

  return (
    <div ref={containerRef} className="relative inline-flex shrink-0 items-center">
      <button
        type="button"
        data-testid="feishu-sync-trigger"
        data-feishu-bound={binding ? 'true' : 'false'}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={binding ? `已绑定飞书群：${binding.externalChatName || binding.externalChatId}` : '连接飞书同步'}
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex h-[22px] shrink-0 items-center gap-1 rounded border px-1.5 text-[10px] font-medium leading-none transition-colors ${
          binding
            ? 'border-emerald-500/45 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-300'
            : 'border-border/65 bg-card/80 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground'
        }`}
      >
        {binding ? (
          <>
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
            <span>飞书已连</span>
          </>
        ) : (
          <>
            <MessageSquare className="h-2.5 w-2.5 shrink-0" />
            <span>飞书</span>
          </>
        )}
      </button>

      {open && (
        <div
          data-testid="feishu-sync-popover"
          data-escape-layer="feishu-sync-popover"
          role="dialog"
          aria-label="飞书同步设置"
          className="absolute right-0 top-full z-50 mt-1.5 w-72 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl"
        >
          {!isBridgeEnabled ? (
            <div className="space-y-2.5">
              <div className="flex items-center gap-2">
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <MessageSquare className="h-3.5 w-3.5" />
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-foreground">飞书 IM 桥接未开启</div>
                  <div className="text-[11px] text-muted-foreground">
                    开启后可将本频道 1:1 双向同步到手机飞书
                  </div>
                </div>
              </div>
              {onOpenImSettings && (
                <button
                  type="button"
                  data-testid="feishu-open-settings-btn"
                  onClick={handleOpenSettings}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  <Settings2 className="h-3.5 w-3.5" />
                  <span>前往设置开启飞书 IM</span>
                </button>
              )}
            </div>
          ) : binding ? (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    <span>已双向同步至飞书</span>
                  </div>
                  <div
                    data-testid="feishu-bound-chat-name"
                    className="mt-0.5 truncate text-xs font-semibold text-foreground"
                    title={binding.externalChatName || binding.externalChatId}
                  >
                    {binding.externalChatName || binding.externalChatId}
                  </div>
                </div>
                {onOpenImSettings && (
                  <button
                    type="button"
                    title="打开飞书 IM 设置"
                    onClick={handleOpenSettings}
                    className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-muted-foreground">推送模式</div>
                <div className="grid grid-cols-2 gap-1 rounded-lg border border-border/70 bg-muted/40 p-0.5">
                  <button
                    type="button"
                    data-testid="feishu-sync-mode-all"
                    disabled={busyAction !== null}
                    onClick={() => void handleChangeSyncMode('all')}
                    className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                      binding.syncMode === 'all'
                        ? 'bg-background text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {binding.syncMode === 'all' && <Check className="h-3 w-3 text-emerald-500" />}
                    <span>全量同步</span>
                  </button>
                  <button
                    type="button"
                    data-testid="feishu-sync-mode-important"
                    disabled={busyAction !== null}
                    onClick={() => void handleChangeSyncMode('important')}
                    className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                      binding.syncMode === 'important'
                        ? 'bg-background text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {binding.syncMode === 'important' && <Check className="h-3 w-3 text-emerald-500" />}
                    <span>仅重要提醒</span>
                  </button>
                </div>
              </div>

              {actionError && (
                <div
                  role="alert"
                  className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
                >
                  {actionError}
                </div>
              )}

              <div className="flex items-center justify-end border-t border-border/60 pt-2">
                <button
                  type="button"
                  data-testid="feishu-unbind-btn"
                  disabled={busyAction !== null}
                  onClick={() => void handleUnbind()}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
                >
                  {busyAction === 'unbind' ? (
                    <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                  ) : (
                    <Unlink className="h-3 w-3" />
                  )}
                  <span>解除绑定</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold text-foreground">
                  {isDm ? '同步此单聊到飞书' : '同步此群聊到飞书'}
                </div>
                {onOpenImSettings && (
                  <button
                    type="button"
                    title="打开飞书 IM 设置"
                    onClick={handleOpenSettings}
                    className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <button
                type="button"
                data-testid="feishu-sync-channel-btn"
                disabled={busyAction !== null}
                onClick={() => void handleSyncChannel()}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              >
                {busyAction === 'sync' ? (
                  <PixelBusyMatrix className="h-3 w-3 shrink-0" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                <span>{isDm ? '同步到飞书单聊' : '一键创建飞书群并拉我'}</span>
              </button>

              <div className="border-t border-border/60 pt-2">
                <button
                  type="button"
                  data-testid="feishu-bind-existing-toggle"
                  onClick={handleToggleExisting}
                  className="flex w-full items-center justify-between rounded-md px-1.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                >
                  <span className="inline-flex items-center gap-1">
                    <Link2 className="h-3 w-3" />
                    <span>绑定已有飞书群</span>
                  </span>
                  {existingOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                </button>

                {existingOpen && (
                  <div className="mt-1.5 space-y-1.5">
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        value={chatFilter}
                        onChange={(event) => setChatFilter(event.target.value)}
                        placeholder="筛选飞书群名…"
                        className="h-6 min-w-0 flex-1 rounded border border-border/70 bg-background px-2 text-[11px] text-foreground placeholder:text-muted-foreground/70 focus:border-primary/60 focus:outline-none"
                      />
                      <button
                        type="button"
                        title="刷新飞书群列表"
                        disabled={loadingChats}
                        onClick={() => void loadExistingChats()}
                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-border/70 bg-background text-muted-foreground hover:text-foreground disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3 w-3 ${loadingChats ? 'animate-spin' : ''}`} />
                      </button>
                    </div>

                    {loadingChats ? (
                      <div className="flex items-center justify-center gap-1.5 py-3 text-[11px] text-muted-foreground">
                        <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                        <span>正在获取飞书群…</span>
                      </div>
                    ) : filteredChats.length === 0 ? (
                      <div className="py-2 text-center text-[11px] text-muted-foreground">
                        暂无可绑定的飞书群
                      </div>
                    ) : (
                      <div className="max-h-40 space-y-0.5 overflow-y-auto pr-0.5">
                        {filteredChats.map((chat) => (
                          <button
                            key={chat.chatId}
                            type="button"
                            data-testid={`feishu-existing-chat-${chat.chatId}`}
                            disabled={busyAction !== null}
                            onClick={() => void handleBindExistingChat(chat)}
                            className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[11px] transition-colors hover:bg-accent disabled:opacity-50"
                          >
                            <span className="truncate font-medium text-foreground">{chat.name || chat.chatId}</span>
                            {busyAction === `bind:${chat.chatId}` ? (
                              <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                            ) : (
                              <span className="shrink-0 text-[10px] text-primary">绑定</span>
                            )}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {actionError && (
                <div
                  role="alert"
                  className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
                >
                  {actionError}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

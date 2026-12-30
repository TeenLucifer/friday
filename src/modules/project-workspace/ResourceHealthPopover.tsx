import { useCallback, useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Activity, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';

import type {
  NodeRuntimeHealthSnapshot,
  RuntimeHealthCleanupRequest,
  RuntimeHealthCleanupResponse,
  RuntimeHealthCleanupSkipReason,
  RuntimeHealthProcessMemory,
  RuntimeHealthPtyItem,
  RuntimeHealthSessionMode,
  RuntimeHealthSummary,
} from '@shared/runtime-ops-contract';
import { authenticatedFetch, readApiJson } from '@/shared/api';
import { withNodeApiPrefix } from '@/shared/nodeRouting';
import {
  PixelCloseIcon,
  restoreFocusSafely,
  useOverlayLayer,
} from '@/shared/ui';

export type {
  NodeRuntimeHealthSnapshot,
  RuntimeHealthCleanupRequest,
  RuntimeHealthCleanupResponse,
  RuntimeHealthCleanupSkipReason,
  RuntimeHealthProcessMemory,
  RuntimeHealthPtyItem,
  RuntimeHealthSessionMode,
  RuntimeHealthSummary,
};

/** Derives interactive PTY count and on-demand background runner count cleanly across v3.6.x and v3.7.1 payloads. */
export function resolveRuntimeSessionCounts(
  snapshot: NodeRuntimeHealthSnapshot | null | undefined,
): { ptyCount: number; headlessCount: number } {
  if (!snapshot) return { ptyCount: 0, headlessCount: 0 };
  const items = snapshot.ptys ?? [];
  const headlessItems = items.filter((item) => item.runtimeMode === 'headless').length;
  const ptyItems = items.length - headlessItems;
  const declaredHeadless =
    typeof snapshot.summary.headlessRunners === 'number' && Number.isFinite(snapshot.summary.headlessRunners)
      ? Math.max(0, Math.trunc(snapshot.summary.headlessRunners))
      : 0;
  if (headlessItems > 0) {
    return {
      ptyCount: ptyItems,
      headlessCount: Math.max(headlessItems, declaredHeadless),
    };
  }
  return {
    ptyCount: Math.max(0, Math.trunc(snapshot.summary.totalPtys ?? 0)),
    headlessCount: declaredHeadless,
  };
}

/** Fetches the active node's runtime health & PTY inventory via Contract C (`GET /api/nodes/local/runtime-health`). */
export async function fetchNodeRuntimeHealth(
  nodeId: string,
  selfPeerId?: string | null,
  signal?: AbortSignal,
): Promise<NodeRuntimeHealthSnapshot> {
  const url = withNodeApiPrefix('/api/nodes/local/runtime-health', nodeId, selfPeerId);
  const response = await authenticatedFetch(url, {
    headers: nodeId ? { 'X-Friday-Target-Node': nodeId } : {},
    ...(signal ? { signal } : {}),
  });
  const payload = await readApiJson<NodeRuntimeHealthSnapshot>(response);
  if (!payload || payload.ok !== true || !payload.summary || !Array.isArray(payload.ptys)) {
    throw new Error('运行体检响应格式异常');
  }
  return payload;
}

/** Triggers safe anti-kill PTY cleanup via Contract C (`POST /api/nodes/local/runtime-health/cleanup-ptys`). */
export async function cleanupNodeRuntimePtys(
  nodeId: string,
  body: RuntimeHealthCleanupRequest,
  selfPeerId?: string | null,
  signal?: AbortSignal,
): Promise<RuntimeHealthCleanupResponse> {
  const url = withNodeApiPrefix('/api/nodes/local/runtime-health/cleanup-ptys', nodeId, selfPeerId);
  const response = await authenticatedFetch(url, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: nodeId ? { 'X-Friday-Target-Node': nodeId } : {},
    ...(signal ? { signal } : {}),
  });
  const payload = await readApiJson<RuntimeHealthCleanupResponse>(response);
  if (!payload || payload.ok !== true || !Array.isArray(payload.terminated) || !Array.isArray(payload.skipped)) {
    throw new Error('清理终端响应格式异常');
  }
  return payload;
}

/** Formats byte counts into compact human-readable MB/GB strings. */
export function formatRuntimeMemoryBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(1)} GB`;
  }
  return `${Math.round(mb)} MB`;
}

function formatIdleDuration(idleMs: number): string {
  if (!Number.isFinite(idleMs) || idleMs < 60_000) return '活跃';
  const mins = Math.floor(idleMs / 60_000);
  if (mins < 60) return `空闲 ${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `空闲 ${hours}h${remMins}m` : `空闲 ${hours}h`;
}

const SKIP_REASON_LABELS: Record<RuntimeHealthCleanupSkipReason, string> = {
  busy: '运行忙中',
  has_draft: '存在未发草稿',
  attached: '已有终端重连',
  claimed: '刚收到派发唤醒',
  protected: '受保护终端',
  not_found: '已自动退出',
};

/** Summarizes a cleanup response into a clear Chinese feedback message including anti-kill skip reasons. */
export function formatCleanupResultNotice(result: RuntimeHealthCleanupResponse): string {
  const parts: string[] = [];
  if (result.terminated.length > 0) {
    parts.push(`已安全清理 ${result.terminated.length} 个无主终端`);
  } else {
    parts.push('本次未终止终端');
  }
  if (result.skipped.length > 0) {
    const reasonCounts = new Map<RuntimeHealthCleanupSkipReason, number>();
    for (const item of result.skipped) {
      reasonCounts.set(item.reason, (reasonCounts.get(item.reason) ?? 0) + 1);
    }
    const details = Array.from(reasonCounts.entries())
      .map(([reason, count]) => `${SKIP_REASON_LABELS[reason] ?? reason} ${count}`)
      .join('、');
    parts.push(`已实时保护跳过 ${result.skipped.length} 个（${details}）`);
  }
  return parts.join('；');
}

function canCleanSinglePty(pty: RuntimeHealthPtyItem): boolean {
  return pty.runtimeMode !== 'headless' && !pty.protected && !pty.busy && !pty.hasDraft && !pty.hasActiveWs;
}

export type ResourceHealthPopoverProps = {
  open: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  nodeName: string;
  offline: boolean;
  snapshot: NodeRuntimeHealthSnapshot | null;
  loading: boolean;
  cleaning: boolean;
  error: string | null;
  cleanupNotice: string | null;
  onDismissNotice: () => void;
  onRefresh: () => void;
  onCleanupOrphans: () => void;
  onCleanupSelected: (ptyKey: string) => void;
};

/** Rendered by DesktopStatusBar to inspect server memory, managed PTYs, orphan processes, and execute safe anti-kill cleanup. */
export default function ResourceHealthPopover({
  open,
  onClose,
  triggerRef,
  nodeName,
  offline,
  snapshot,
  loading,
  cleaning,
  error,
  cleanupNotice,
  onDismissNotice,
  onRefresh,
  onCleanupOrphans,
  onCleanupSelected,
}: ResourceHealthPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const handleCloseWithFocusReturn = useCallback(() => {
    onClose();
    restoreFocusSafely(triggerRef.current);
  }, [onClose, triggerRef]);

  useOverlayLayer({
    open,
    kind: 'popover',
    closeOnEscape: true,
    onClose: handleCloseWithFocusReturn,
  });

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        (target && popoverRef.current?.contains(target))
        || (target && triggerRef.current?.contains(target))
      ) {
        return;
      }
      onClose();
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [onClose, open, triggerRef]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const orderedPtys = [...(snapshot?.ptys ?? [])].sort((a, b) => {
    const score = (item: RuntimeHealthPtyItem) => {
      if (item.isOrphan && !item.protected) return 0;
      if (item.busy) return 1;
      if (item.hasActiveWs) return 2;
      if (item.protected) return 3;
      return 4;
    };
    const diff = score(a) - score(b);
    if (diff !== 0) return diff;
    return (b.rssBytes ?? 0) - (a.rssBytes ?? 0);
  });

  const cleanableOrphanCount = orderedPtys.filter(
    (pty) => pty.runtimeMode !== 'headless' && pty.isOrphan && !pty.protected,
  ).length;
  const orphanCount = snapshot?.summary.orphanPtys ?? 0;
  const { ptyCount, headlessCount } = resolveRuntimeSessionCounts(snapshot);

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={`运行体检 · ${nodeName}`}
      data-testid="resource-health-popover"
      data-overlay-managed="true"
      data-overlay-kind="popover"
      data-escape-layer="resource-health-popover"
      className="friday-gba-menu friday-gba-step-enter fixed bottom-[34px] right-3 z-[9850] flex max-h-[min(74vh,520px)] w-[430px] max-w-[calc(100vw-24px)] flex-col overflow-hidden text-popover-foreground"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Activity className="h-3.5 w-3.5 shrink-0 text-primary dark:text-[var(--gba-blue)]" />
          <span className="truncate text-xs font-semibold text-foreground">
            运行体检 · {nodeName}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="resource-health-refresh"
            aria-label="刷新运行体检"
            title="刷新运行体检"
            disabled={loading || cleaning || offline}
            onClick={onRefresh}
            className="friday-gba-btn-secondary inline-flex h-6 w-6 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-45"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            data-testid="resource-health-close"
            aria-label="关闭运行体检抽屉"
            onClick={handleCloseWithFocusReturn}
            className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {offline ? (
        <p data-testid="resource-health-offline" className="px-4 py-6 text-center text-xs text-muted-foreground">
          当前节点离线，暂无法拉取进程与 PTY 体检数据
        </p>
      ) : (
        <>
          {snapshot && (
            <div className="grid grid-cols-3 gap-2 border-b border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--surface-hover)_35%,transparent)] px-3 py-2">
              <div className="space-y-0.5">
                <div className="text-[10px] text-muted-foreground">服务内存</div>
                <div data-testid="resource-health-rss" className="font-mono text-xs font-semibold text-foreground">
                  {formatRuntimeMemoryBytes(snapshot.processMemory.rssBytes)}
                </div>
                <div className="font-mono text-[10px] text-muted-foreground">
                  Heap {formatRuntimeMemoryBytes(snapshot.processMemory.heapUsedBytes)}
                </div>
              </div>
              <div className="space-y-0.5">
                <div className="text-[10px] text-muted-foreground">
                  {headlessCount > 0 ? '运行进程' : '托管 PTY'}
                </div>
                <div data-testid="resource-health-pty-summary" className="font-mono text-xs font-semibold text-foreground">
                  {headlessCount > 0 ? (
                    <>
                      <span>{ptyCount} 终端</span>
                      <span data-testid="resource-health-headless-summary" className="text-primary dark:text-[var(--gba-blue)]">
                        {' '}· {headlessCount} 后台
                      </span>
                    </>
                  ) : (
                    `${ptyCount} 个`
                  )}
                </div>
                <div className="text-[10px] text-muted-foreground">
                  {snapshot.summary.activeWsPtys} 连接 · {snapshot.summary.busyPtys} 忙
                </div>
              </div>
              <div className="space-y-0.5">
                <div className="text-[10px] text-muted-foreground">无主孤儿</div>
                <div
                  data-testid="resource-health-orphan-count"
                  className={`font-mono text-xs font-semibold ${
                    orphanCount > 0
                      ? 'text-amber-700 dark:text-amber-400'
                      : 'text-emerald-700 dark:text-emerald-400'
                  }`}
                >
                  {orphanCount} 个
                </div>
                <div className="font-mono text-[10px] text-muted-foreground">
                  PTY {formatRuntimeMemoryBytes(snapshot.summary.totalPtyRssBytes)}
                </div>
              </div>
            </div>
          )}

          {cleanupNotice && (
            <div
              role="status"
              data-testid="resource-health-cleanup-notice"
              className="flex items-start justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--gba-blue)_10%,transparent)] px-3 py-2 text-[11px] leading-relaxed text-foreground"
            >
              <span className="min-w-0 break-words">{cleanupNotice}</span>
              <button
                type="button"
                aria-label="关闭清理提示"
                onClick={onDismissNotice}
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                <PixelCloseIcon className="h-3 w-3" />
              </button>
            </div>
          )}

          {error && (
            <div
              role="alert"
              data-testid="resource-health-error"
              className="border-b border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--gba-red)_10%,transparent)] px-3 py-2 text-[11px] text-destructive"
            >
              {error}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 border-b border-[var(--surface-hairline)] px-3 py-2">
            <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              清理前实时复检忙态、草稿、WS 与新唤醒
            </span>
            <button
              type="button"
              data-testid="resource-health-cleanup-orphans-btn"
              disabled={cleaning || (!snapshot && loading) || offline || (orphanCount === 0 && cleanableOrphanCount === 0)}
              onClick={onCleanupOrphans}
              className="friday-gba-btn-secondary inline-flex shrink-0 items-center gap-1 px-2 py-1 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Trash2 className="h-3 w-3" />
              {cleaning ? '清理中…' : `清理安全孤儿${orphanCount > 0 ? ` (${orphanCount})` : ''}`}
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
            {loading && !snapshot ? (
              <p className="py-5 text-center text-xs text-muted-foreground">正在采集节点运行状态…</p>
            ) : orderedPtys.length === 0 ? (
              <p data-testid="resource-health-empty" className="py-5 text-center text-xs text-muted-foreground">
                当前无活跃托管终端，内存状态干净
              </p>
            ) : (
              <ul className="space-y-1.5" data-testid="resource-health-pty-list">
                {orderedPtys.map((pty) => {
                  const ownerLabel = pty.agentName || pty.taskId || pty.ptyKey;
                  const cleanable = canCleanSinglePty(pty);
                  const isHeadless = pty.runtimeMode === 'headless';
                  return (
                    <li
                      key={pty.ptyKey}
                      data-testid={`resource-health-pty-${pty.ptyKey}`}
                      data-orphan={pty.isOrphan ? 'true' : 'false'}
                      data-runtime-mode={isHeadless ? 'headless' : 'pty'}
                      className="flex items-center justify-between gap-2 rounded-sm border border-[var(--surface-hairline)] bg-[color-mix(in_srgb,var(--surface-hover)_28%,transparent)] px-2.5 py-1.5"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="max-w-[140px] truncate text-xs font-medium text-foreground" title={ownerLabel}>
                            {ownerLabel}
                          </span>
                          {pty.provider && (
                            <span className="rounded-sm bg-[var(--surface-hover)] px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {pty.provider}
                            </span>
                          )}
                          {isHeadless ? (
                            <span
                              data-testid={`resource-health-mode-tag-${pty.ptyKey}`}
                              className="rounded-sm bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] px-1 py-0.5 text-[10px] font-medium text-primary dark:text-[var(--gba-blue)]"
                            >
                              后台
                            </span>
                          ) : headlessCount > 0 ? (
                            <span
                              data-testid={`resource-health-mode-tag-${pty.ptyKey}`}
                              className="rounded-sm bg-[var(--surface-hover)] px-1 py-0.5 text-[10px] font-medium text-muted-foreground"
                            >
                              终端
                            </span>
                          ) : null}
                          {!isHeadless && pty.isOrphan && !pty.protected && (
                            <span
                              data-testid={`resource-health-orphan-tag-${pty.ptyKey}`}
                              className="rounded-sm bg-[color-mix(in_srgb,var(--gba-gold)_22%,transparent)] px-1 py-0.5 text-[10px] font-medium text-[var(--gba-gold-text)]"
                            >
                              无主孤儿
                            </span>
                          )}
                          {pty.protected && (
                            <span
                              title={pty.protectedReason || '受保护会话，禁止自动清理'}
                              className="rounded-sm bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] px-1 py-0.5 text-[10px] font-medium text-primary dark:text-[var(--gba-blue)]"
                            >
                              受保护
                            </span>
                          )}
                          {pty.busy && (
                            <span className="rounded-sm bg-[color-mix(in_srgb,#10b981_16%,transparent)] px-1 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                              忙中
                            </span>
                          )}
                          {pty.hasDraft && (
                            <span className="rounded-sm bg-[color-mix(in_srgb,#f59e0b_16%,transparent)] px-1 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                              有草稿
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-muted-foreground">
                          <span>PID {pty.pid ?? '—'}</span>
                          <span>RSS {formatRuntimeMemoryBytes(pty.rssBytes)}</span>
                          <span>
                            {isHeadless
                              ? (pty.busy ? '后台执行中' : formatIdleDuration(pty.idleMs))
                              : pty.hasActiveWs
                                ? `WS ${pty.wsCount}`
                                : formatIdleDuration(pty.idleMs)}
                          </span>
                        </div>
                      </div>
                      {cleanable && (
                        <button
                          type="button"
                          data-testid={`resource-health-clean-pty-${pty.ptyKey}`}
                          disabled={cleaning || offline}
                          onClick={() => onCleanupSelected(pty.ptyKey)}
                          className="friday-gba-btn-secondary shrink-0 px-2 py-0.5 text-[10px] font-medium disabled:opacity-45"
                        >
                          清理
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}

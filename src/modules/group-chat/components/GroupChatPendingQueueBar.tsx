import { useState } from 'react';
import { Check, ChevronDown, ChevronUp, Clock, Pencil, Trash2, Zap } from 'lucide-react';

import type { GroupPendingQueueItem } from '@/modules/group-chat/utils/wave3Compat';
import { ImeInput, PixelCloseIcon } from '@/shared/ui';

export type GroupChatPendingQueueBarProps = {
  items: readonly GroupPendingQueueItem[];
  readOnly?: boolean;
  onEditItem: (queueId: string, content: string) => Promise<void>;
  onDeleteItem: (queueId: string) => Promise<void>;
  onSteerItem: (queueId: string) => Promise<void>;
};

/**
 * Visual pending busy-queue strip mounted directly above `GroupChatComposer` in `GroupChatSidebar`:
 * - Renders `null` when `items.length === 0` (zero vertical footprint when idle);
 * - Allows inspecting queued messages, inline editing via IME-safe `ImeInput`, cancelling,
 *   and one-click `steer` (priority injection) while an agent is busy.
 */
export function GroupChatPendingQueueBar({
  items,
  readOnly = false,
  onEditItem,
  onDeleteItem,
  onSteerItem,
}: GroupChatPendingQueueBarProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [busyAction, setBusyAction] = useState<{ queueId: string; kind: 'edit' | 'delete' | 'steer' } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  if (items.length === 0) {
    return null;
  }

  const activeEditingItem = editingQueueId
    ? items.find((item) => item.queueId === editingQueueId) ?? null
    : null;

  const startEdit = (item: GroupPendingQueueItem) => {
    if (readOnly || busyAction) return;
    setActionError(null);
    setEditingQueueId(item.queueId);
    setEditDraft(item.content);
  };

  const cancelEdit = () => {
    setEditingQueueId(null);
    setEditDraft('');
    setActionError(null);
  };

  const commitEdit = async (queueId: string) => {
    const trimmed = editDraft.trim();
    if (!trimmed) {
      setActionError('待发内容不能为空');
      return;
    }
    if (busyAction) return;
    setBusyAction({ queueId, kind: 'edit' });
    setActionError(null);
    try {
      await onEditItem(queueId, trimmed);
      setEditingQueueId(null);
      setEditDraft('');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '更新待发消息失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async (queueId: string) => {
    if (readOnly || busyAction) return;
    setBusyAction({ queueId, kind: 'delete' });
    setActionError(null);
    try {
      await onDeleteItem(queueId);
      if (editingQueueId === queueId) {
        setEditingQueueId(null);
        setEditDraft('');
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '取消待发消息失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSteer = async (queueId: string) => {
    if (readOnly || busyAction) return;
    setBusyAction({ queueId, kind: 'steer' });
    setActionError(null);
    try {
      await onSteerItem(queueId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '插队引导失败');
    } finally {
      setBusyAction(null);
    }
  };

  const firstPreview = items[0]?.preview || items[0]?.content || '';

  return (
    <section
      data-testid="group-chat-pending-queue-bar"
      aria-label="员工忙时待发消息队列"
      className="mx-5 mb-2 shrink-0 border border-[var(--surface-hairline)] [clip-path:var(--gba-cut-sm)] sm:mx-7"
      style={{
        backgroundColor: 'color-mix(in srgb, var(--gba-blue, #2563EB) 6%, var(--surface-card))',
      }}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <button
          type="button"
          data-testid="pending-queue-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-[11px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
        >
          <span
            className="inline-flex shrink-0 items-center gap-1 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums leading-none [clip-path:var(--gba-cut-sm)]"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--gba-blue, #2563EB) 16%, transparent)',
              color: 'var(--gba-blue, #2563EB)',
            }}
          >
            <Clock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span>待发队列 {items.length}</span>
          </span>
          {collapsed && firstPreview && (
            <span className="min-w-0 truncate text-[11px] text-muted-foreground">
              {firstPreview}
            </span>
          )}
          {collapsed ? (
            <ChevronUp className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronDown className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
        </button>
      </div>

      {actionError && (
        <div
          data-testid="pending-queue-error"
          role="alert"
          className="border-t border-[var(--surface-hairline)] px-3 py-1 text-[11px] text-destructive"
          style={{
            backgroundColor: 'color-mix(in srgb, #D73447 8%, transparent)',
          }}
        >
          {actionError}
        </div>
      )}

      {!collapsed && (
        <ul
          aria-label="待发消息列表"
          className="max-h-40 divide-y divide-[var(--surface-hairline)] overflow-y-auto border-t border-[var(--surface-hairline)]"
        >
          {items.map((item, idx) => {
            const isEditing = activeEditingItem?.queueId === item.queueId;
            const isRowBusy = busyAction?.queueId === item.queueId;
            const targetLabel = item.agentName || item.agentId || '目标成员';

            return (
              <li
                key={item.queueId}
                data-testid={`pending-queue-item-${item.queueId}`}
                data-queue-position={item.position}
                className="flex flex-col gap-1.5 px-3 py-2 text-[12px]"
              >
                <div className="flex items-center gap-2">
                  <span
                    className="inline-flex shrink-0 items-center px-1 py-0.5 text-[10px] font-semibold tabular-nums leading-none text-muted-foreground [clip-path:var(--gba-cut-sm)]"
                    style={{
                      backgroundColor: 'color-mix(in srgb, var(--surface-hover) 80%, transparent)',
                    }}
                  >
                    #{idx + 1}
                  </span>
                  <span className="shrink-0 text-[11px] font-medium text-foreground">
                    {targetLabel}
                  </span>

                  {!isEditing && (
                    <span
                      data-testid={`pending-queue-preview-${item.queueId}`}
                      title={item.content}
                      className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground"
                    >
                      {item.preview || item.content}
                    </span>
                  )}

                  {!readOnly && !isEditing && (
                    <div className="ml-auto flex shrink-0 items-center gap-1">
                      {item.canSteer && (
                        <button
                          type="button"
                          data-testid={`pending-queue-steer-${item.queueId}`}
                          disabled={Boolean(busyAction)}
                          title="优先插队引导当前忙态员工"
                          onClick={() => void handleSteer(item.queueId)}
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] font-semibold transition-colors [clip-path:var(--gba-cut-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] disabled:opacity-45"
                          style={{
                            backgroundColor: 'color-mix(in srgb, var(--gba-gold-fill, #F0AE25) 20%, transparent)',
                            color: 'var(--gba-gold-text, #975800)',
                          }}
                        >
                          <Zap className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                          <span>{isRowBusy && busyAction?.kind === 'steer' ? '插队中…' : '插队'}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid={`pending-queue-edit-${item.queueId}`}
                        disabled={Boolean(busyAction)}
                        aria-label={`编辑待发消息 #${idx + 1}`}
                        title="编辑内容"
                        onClick={() => startEdit(item)}
                        className="flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] disabled:opacity-45"
                      >
                        <Pencil className="h-3 w-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        data-testid={`pending-queue-delete-${item.queueId}`}
                        disabled={Boolean(busyAction)}
                        aria-label={`取消待发消息 #${idx + 1}`}
                        title="取消发送"
                        onClick={() => void handleDelete(item.queueId)}
                        className="flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] disabled:opacity-45"
                      >
                        <Trash2 className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>

                {isEditing && (
                  <div className="flex items-center gap-1.5">
                    <ImeInput
                      data-testid={`pending-queue-edit-input-${item.queueId}`}
                      aria-label={`编辑第 ${idx + 1} 条待发消息`}
                      value={editDraft}
                      autoFocus
                      disabled={isRowBusy}
                      onValueChange={setEditDraft}
                      onEnter={(event) => {
                        event.preventDefault();
                        void commitEdit(item.queueId);
                      }}
                      onEscape={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        cancelEdit();
                      }}
                      className="h-7 min-w-0 flex-1 border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-2 text-[12px] text-foreground outline-none [clip-path:var(--gba-cut-sm)] focus:border-[var(--gba-blue)]"
                    />
                    <button
                      type="button"
                      data-testid={`pending-queue-save-${item.queueId}`}
                      disabled={isRowBusy}
                      aria-label="保存修改"
                      title="保存 (Enter)"
                      onClick={() => void commitEdit(item.queueId)}
                      className="inline-flex h-7 items-center gap-1 px-2 text-[11px] font-semibold text-white transition-opacity [clip-path:var(--gba-cut-sm)] hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)] disabled:opacity-50"
                      style={{ backgroundColor: 'var(--gba-blue, #2563EB)' }}
                    >
                      <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>保存</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`pending-queue-cancel-edit-${item.queueId}`}
                      disabled={isRowBusy}
                      aria-label="取消编辑"
                      title="取消 (Esc)"
                      onClick={cancelEdit}
                      className="flex h-7 w-7 items-center justify-center border border-[var(--surface-hairline)] text-muted-foreground transition-colors [clip-path:var(--gba-cut-sm)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-blue)]"
                    >
                      <PixelCloseIcon className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

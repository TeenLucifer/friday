import { useEffect, useRef, useState } from 'react';
import { Pencil } from 'lucide-react';

import { useNodes } from '@/modules/nodes';
import { useTasks } from '@/modules/tasks/context/TasksContext';
import { normalizePeerId } from '@/shared/nodeRouting';
import type { LLMProvider } from '@/shared/types';

export type SessionInlineRenameControlProps = {
  taskId: string;
  nodeId: string;
  sessionId: string;
  provider?: LLMProvider | null;
  /** Live display label currently shown for this session. */
  currentLabel: string;
  /** Whether the binding currently has an explicit user-provided label. */
  hasExplicitLabel?: boolean;
  /** Fallback title when the user clears the label. */
  fallbackTitle?: string;
  /** Optional prefix for `data-testid` (`${prefix}-trigger` / `${prefix}-input`). */
  testIdPrefix?: string;
  /** Optional class override for the trigger label text. */
  triggerClassName?: string;
  /** Optional class override for the inline input element. */
  inputClassName?: string;
  /** Optional callback invoked after a successful rename (e.g. to refresh chat members/channels). */
  onRenamed?: (nextTitle: string) => void;
  /** Disables inline session renaming (e.g. when owning peer is offline). */
  disabled?: boolean;
};

/** Shared IME-safe inline session rename control used in DM channel headers. */
export function SessionInlineRenameControl({
  taskId,
  nodeId,
  sessionId,
  provider,
  currentLabel,
  hasExplicitLabel = true,
  fallbackTitle,
  testIdPrefix = 'context-bar-session-rename',
  triggerClassName = 'text-[11px] text-muted-foreground hover:bg-accent/70 hover:text-foreground',
  inputClassName = 'h-5 w-36 max-w-[180px] text-[11px]',
  onRenamed,
  disabled = false,
}: SessionInlineRenameControlProps) {
  const { renameSession, workspaceActions } = useTasks();
  const { isNodeOffline: checkNodeOffline } = useNodes();
  const resolvedNodeId = normalizePeerId(nodeId);
  const isNodeOffline = checkNodeOffline(resolvedNodeId);
  const isDisabled = disabled || isNodeOffline;
  const resolvedProvider: LLMProvider = provider ?? 'agy';
  const safeFallback = fallbackTitle?.trim() || sessionId.slice(0, 12);
  const editKey = `${resolvedNodeId}:${taskId}:${resolvedProvider}:${sessionId}`;

  const [activeEditKey, setActiveEditKey] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const isImeComposingRef = useRef(false);
  const skipBlurCommitRef = useRef(false);

  const isEditing = !isDisabled && activeEditKey === editKey;

  useEffect(() => {
    if (!isEditing) return;
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [isEditing]);

  const beginRename = () => {
    if (isDisabled) return;
    isImeComposingRef.current = false;
    skipBlurCommitRef.current = false;
    setActiveEditKey(editKey);
    setDraft(currentLabel);
  };

  const cancelRename = () => {
    isImeComposingRef.current = false;
    setActiveEditKey(null);
    setDraft('');
  };

  const commitRename = async () => {
    if (!isEditing) return;
    const trimmed = draft.trim();
    const initial = currentLabel.trim();
    isImeComposingRef.current = false;
    setActiveEditKey(null);
    setDraft('');

    if (!trimmed && !hasExplicitLabel) return;
    if (trimmed && trimmed === initial) return;
    if (typeof renameSession !== 'function') return;

    try {
      const updatedTask = await renameSession(taskId, sessionId, trimmed, resolvedProvider, resolvedNodeId);
      const updatedBinding = updatedTask?.sessions?.find(
        (item) => item.id === sessionId && item.provider === resolvedProvider,
      ) ?? updatedTask?.sessions?.find((item) => item.id === sessionId);
      const nextTabTitle = updatedBinding?.label?.trim() || trimmed || safeFallback;
      workspaceActions.syncSessionTabTitle?.({
        sessionId,
        title: nextTabTitle,
        provider: resolvedProvider,
        nodeId: resolvedNodeId,
      });
      onRenamed?.(nextTabTitle);
    } catch {
      // TasksContext rolls back via fetchTasksForNode on failure.
    }
  };

  if (isEditing) {
    return (
      <input
        ref={inputRef}
        type="text"
        data-testid={`${testIdPrefix}-input`}
        aria-label="编辑当前会话名称"
        placeholder={safeFallback}
        value={draft}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => setDraft(event.target.value)}
        onCompositionStart={() => {
          isImeComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          isImeComposingRef.current = false;
        }}
        onKeyDown={(event) => {
          if (
            event.key === 'Enter'
            && (isImeComposingRef.current || event.nativeEvent.isComposing || event.keyCode === 229)
          ) {
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            skipBlurCommitRef.current = true;
            void commitRename();
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            skipBlurCommitRef.current = true;
            cancelRename();
          }
        }}
        onBlur={() => {
          if (skipBlurCommitRef.current) {
            skipBlurCommitRef.current = false;
            return;
          }
          void commitRename();
        }}
        className={`rounded border border-primary/50 bg-background px-1.5 text-foreground outline-none focus:border-primary ${inputClassName}`}
      />
    );
  }

  return (
    <button
      type="button"
      data-testid={`${testIdPrefix}-trigger`}
      disabled={isDisabled}
      aria-label={`编辑会话名：${currentLabel}`}
      title={isDisabled ? `${currentLabel}（节点离线，暂不支持修改）` : `${currentLabel} · 点击修改会话名`}
      onClick={(event) => {
        event.stopPropagation();
        if (isDisabled) return;
        beginRename();
      }}
      className={`group/sess inline-flex max-w-[180px] min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 ${
        isDisabled ? 'cursor-not-allowed opacity-75' : ''
      } ${triggerClassName}`}
    >
      <span className="truncate">{currentLabel}</span>
      {!isDisabled && (
        <Pencil className="h-2.5 w-2.5 shrink-0 opacity-0 transition-opacity group-hover/sess:opacity-100 group-focus-visible/sess:opacity-100" />
      )}
    </button>
  );
}

export type TaskContextDirectoryTarget = {
  name: string;
  path: string;
  nodeId: string;
  kind: 'project-dir' | 'repo';
  repoName?: string;
};

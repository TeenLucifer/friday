import { useState } from 'react';

import { ConfirmDialog } from '@/shared/ui';

export type WorkbenchDetailEventDetail = {
  kind: 'project' | 'agent';
  id: string;
  nodeId?: string;
  returnTo?: {
    panel: 'chat';
    channelId?: string | null;
    msgUid?: string | null;
    restoreComposerFocus?: {
      channelId: string;
      anchor: number;
      head: number;
    } | null;
  };
};

/** Dispatches the cross-module GBA full-page workbench detail navigation event (`friday:open-workbench-detail`). */
export function dispatchOpenWorkbenchDetail(detail: WorkbenchDetailEventDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('friday:open-workbench-detail', {
      detail,
    }),
  );
}

export type ChatConfirmActionSpec = {
  kind: 'restore-project' | 'remove-member' | 'reset-session';
  title: string;
  headline: string;
  description: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
};

type ChatConfirmActionModalProps = {
  action: ChatConfirmActionSpec | null;
  onClose: () => void;
};

/** Unified GBA confirmation dialog backed by shared `ConfirmDialog` replacing legacy custom modals in chat menus. */
export function ChatConfirmActionModal({ action, onClose }: ChatConfirmActionModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [errorState, setErrorState] = useState<{
    action: ChatConfirmActionSpec | null;
    message: string | null;
  }>({ action: null, message: null });
  const errorMessage = errorState.action === action ? errorState.message : null;

  if (!action) return null;

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    setErrorState({ action, message: null });
    try {
      await action.onConfirm();
      onClose();
    } catch (err) {
      setErrorState({
        action,
        message: err instanceof Error && err.message ? err.message : '操作失败，请重试',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ConfirmDialog
      open
      onOpenChange={(next) => {
        if (!next && !submitting) onClose();
      }}
      title={action.title}
      description={action.description || action.headline}
      confirmLabel={action.confirmLabel}
      cancelLabel="取消"
      danger={Boolean(action.danger)}
      loading={submitting}
      onConfirm={handleConfirm}
      testId="chat-context-confirm-modal"
    >
      {errorMessage ? (
        <p data-testid="chat-context-confirm-error" className="text-xs text-destructive">
          {errorMessage}
        </p>
      ) : null}
    </ConfirmDialog>
  );
}

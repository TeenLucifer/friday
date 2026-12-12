import ReactDOM from 'react-dom';
import type { TFunction } from 'i18next';

import { Settings } from '@/modules/settings';
import { ConfirmDialog } from '@/shared/ui';
import type { PendingSidebarDeletion } from '@/shared/types';

type SidebarModalsProps = {
  showSettings: boolean;
  settingsInitialTab: string;
  onCloseSettings: () => void;
  pendingDeletion: PendingSidebarDeletion | null;
  onCancelDeletion: () => void;
  /** Deletes the pending session permanently. */
  onConfirmDeleteSession: () => void;
  t: TFunction;
};

/** Rendered by Sidebar to host Settings and unified single-session delete confirmation modal. */
export default function SidebarModals({
  showSettings,
  settingsInitialTab,
  onCloseSettings,
  pendingDeletion,
  onCancelDeletion,
  onConfirmDeleteSession,
  t,
}: SidebarModalsProps) {
  const isSessionDeleteOpen = pendingDeletion?.kind === 'session';
  const sessionTitle =
    pendingDeletion?.kind === 'session'
      ? pendingDeletion.sessionTitle || t('sessions.unnamed')
      : '';

  return (
    <>
      {showSettings &&
        ReactDOM.createPortal(
          <Settings
            isOpen={showSettings}
            onClose={onCloseSettings}
            initialTab={settingsInitialTab}
          />,
          document.body,
        )}

      <ConfirmDialog
        open={isSessionDeleteOpen}
        onOpenChange={(open) => {
          if (!open) onCancelDeletion();
        }}
        title={t('deleteConfirmation.deleteSession')}
        description={
          <>
            <span>
              {t('deleteConfirmation.confirmDeleteSession', '确认永久删除')}{' '}
              <strong className="font-medium text-foreground">{sessionTitle}</strong>？
            </span>
            <span className="mt-1 block text-xs text-muted-foreground">
              {t('deleteConfirmation.deleteSessionNotice', '删除后会话历史无法恢复。')}
            </span>
          </>
        }
        confirmLabel={t('deleteConfirmation.deleteSessionPermanently', '永久删除')}
        cancelLabel={t('actions.cancel')}
        danger
        onConfirm={onConfirmDeleteSession}
        testId="sidebar-delete-session-dialog"
      />
    </>
  );
}

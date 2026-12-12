import ReactDOM from 'react-dom';
import { AlertTriangle, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Settings } from '@/modules/settings';
import { Button } from '@/shared/ui';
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

/** Rendered by Sidebar to host Settings and single-session delete confirmation modals. */
export default function SidebarModals({
  showSettings,
  settingsInitialTab,
  onCloseSettings,
  pendingDeletion,
  onCancelDeletion,
  onConfirmDeleteSession,
  t,
}: SidebarModalsProps) {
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

      {pendingDeletion?.kind === 'session' &&
        ReactDOM.createPortal(
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]">
            <div className="w-full max-w-md overflow-hidden rounded-xl border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] shadow-2xl">
              <div className="p-6">
                <div className="flex items-start gap-4">
                  <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-full bg-red-100 dark:bg-red-900/30">
                    <AlertTriangle className="h-6 w-6 text-red-600 dark:text-red-400" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="mb-2 text-lg font-semibold text-foreground">
                      {t('deleteConfirmation.deleteSession')}
                    </h3>
                    <p className="mb-1 text-sm text-muted-foreground">
                      {t('deleteConfirmation.confirmDeleteSession', 'Permanently delete')}{' '}
                      <span className="font-medium text-foreground">
                        {pendingDeletion.sessionTitle || t('sessions.unnamed')}
                      </span>
                      ?
                    </p>
                    <p className="mt-3 text-xs text-muted-foreground">
                      {t('deleteConfirmation.deleteSessionNotice', 'The session and its history will be removed. This cannot be undone.')}
                    </p>
                  </div>
                </div>
              </div>
              <div className="flex flex-col gap-2 border-t border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] p-4">
                <Button
                  variant="destructive"
                  className="w-full justify-start bg-red-600 text-white hover:bg-red-700"
                  onClick={onConfirmDeleteSession}
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  {t('deleteConfirmation.deleteSessionPermanently', 'Delete permanently')}
                </Button>
                <Button variant="ghost" className="w-full" onClick={onCancelDeletion}>
                  {t('actions.cancel')}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

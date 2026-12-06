import { useCallback, useState } from 'react';
import type { TFunction } from 'i18next';

import { api } from '@/shared/api';
import type { PendingSidebarDeletion } from '@/shared/types';

type UseSidebarControllerArgs = {
  isMobile: boolean;
  t: TFunction;
  onSessionDelete?: (sessionId: string) => void;
  setSidebarVisible: (visible: boolean) => void;
  sidebarVisible: boolean;
};

/** Coordinates sidebar collapse state, search filter, and single-session delete confirmation. */
export function useSidebarController({
  isMobile,
  t,
  onSessionDelete,
  setSidebarVisible,
  sidebarVisible,
}: UseSidebarControllerArgs) {
  const [searchFilter, setSearchFilter] = useState('');
  const [pendingDeletion, setPendingDeletion] = useState<PendingSidebarDeletion | null>(null);

  const isSidebarCollapsed = !isMobile && !sidebarVisible;

  const showDeleteSessionConfirmation = useCallback(
    (sessionId: string, sessionTitle: string) => {
      setPendingDeletion({ kind: 'session', sessionId, sessionTitle });
    },
    [],
  );

  const confirmDeleteSession = useCallback(async () => {
    if (pendingDeletion?.kind !== 'session') {
      return;
    }

    const { sessionId } = pendingDeletion;
    setPendingDeletion(null);
    try {
      const response = await api.deleteSession(sessionId, true);
      if (response.ok) {
        onSessionDelete?.(sessionId);
      } else {
        const errorText = await response.text();
        console.error('[Sidebar] Failed to delete session:', {
          status: response.status,
          error: errorText,
        });
        alert(t('messages.deleteSessionFailed'));
      }
    } catch (error) {
      console.error('[Sidebar] Error deleting session:', error);
      alert(t('messages.deleteSessionError'));
    }
  }, [onSessionDelete, pendingDeletion, t]);

  const collapseSidebar = useCallback(() => {
    setSidebarVisible(false);
  }, [setSidebarVisible]);

  return {
    isSidebarCollapsed,
    searchFilter,
    pendingDeletion,
    showDeleteSessionConfirmation,
    confirmDeleteSession,
    collapseSidebar,
    setSearchFilter,
    setPendingDeletion,
  };
}

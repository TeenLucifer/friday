import { memo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import { useUiPreferences, useSetUiPreference } from '@/shared/context/UiPreferencesContext';
import { useSidebarController } from '@/modules/sidebar/hooks/useSidebarController';
import type { ActiveDockPanelState } from '@/shared/hooks/useActiveDockPanel';
import type { Project, ProjectSession } from '@/shared/types';
import SidebarContent from '@/modules/sidebar/SidebarContent';
import type { SidebarMode } from '@/modules/sidebar/SidebarActivityRail';
import SidebarModals from '@/modules/sidebar/SidebarModals';

type SidebarProps = {
  sessionPanelWidth?: number;
  onSessionPanelWidthChange?: (width: number, persist?: boolean) => void;
  projects: Project[];
  selectedSession: ProjectSession | null;
  onSessionDelete?: (sessionId: string) => void;
  isLoading: boolean;
  showSettings: boolean;
  settingsInitialTab: string;
  onCloseSettings: () => void;
  isMobile: boolean;
  sidebarMode?: SidebarMode;
  onSidebarModeChange?: (mode: SidebarMode) => void;
  activeDockPanel?: ActiveDockPanelState | null;
  searchExpanded?: boolean;
  onSearchExpandedChange?: (expanded: boolean) => void;
  onHasActiveSearchQueryChange?: (hasQuery: boolean) => void;
};

/** Exported through the sidebar barrel; the project-workspace module renders it as the app's navigation drawer. */
function Sidebar({
  sessionPanelWidth,
  onSessionPanelWidthChange,
  projects,
  selectedSession,
  onSessionDelete,
  isLoading,
  showSettings,
  settingsInitialTab,
  onCloseSettings,
  isMobile,
  sidebarMode,
  onSidebarModeChange,
  activeDockPanel,
  searchExpanded,
  onSearchExpandedChange,
  onHasActiveSearchQueryChange,
}: SidebarProps) {
  const { t } = useTranslation(['sidebar', 'common']);
  const { isPWA } = useDeviceSettings({ trackMobile: false });
  const { sidebarVisible } = useUiPreferences();
  const setPreference = useSetUiPreference();

  const {
    isSidebarCollapsed,
    searchFilter,
    pendingDeletion,
    showDeleteSessionConfirmation,
    confirmDeleteSession,
    collapseSidebar: handleCollapseSidebar,
    setSearchFilter,
    setPendingDeletion,
  } = useSidebarController({
    isMobile,
    t,
    onSessionDelete,
    setSidebarVisible: (visible) => setPreference('sidebarVisible', visible),
    sidebarVisible,
  });

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }

    document.documentElement.classList.toggle('pwa-mode', isPWA);
    document.body.classList.toggle('pwa-mode', isPWA);
  }, [isPWA]);

  return (
    <>
      <SidebarModals
        showSettings={showSettings}
        settingsInitialTab={settingsInitialTab}
        onCloseSettings={onCloseSettings}
        pendingDeletion={pendingDeletion}
        onCancelDeletion={() => setPendingDeletion(null)}
        onConfirmDeleteSession={confirmDeleteSession}
        t={t}
      />

      {isSidebarCollapsed ? null : (
        <SidebarContent
          sessionPanelWidth={sessionPanelWidth}
          onSessionPanelWidthChange={onSessionPanelWidthChange}
          isPWA={isPWA}
          isMobile={isMobile}
          isLoading={isLoading}
          projects={projects}
          selectedSession={selectedSession}
          searchFilter={searchFilter}
          onSearchFilterChange={setSearchFilter}
          onClearSearchFilter={() => setSearchFilter('')}
          onDeleteSession={showDeleteSessionConfirmation}
          onCollapseSidebar={handleCollapseSidebar}
          sidebarMode={sidebarMode}
          onSidebarModeChange={onSidebarModeChange}
          activeDockPanel={activeDockPanel}
          searchExpanded={searchExpanded}
          onSearchExpandedChange={onSearchExpandedChange}
          onHasActiveSearchQueryChange={onHasActiveSearchQueryChange}
          t={t}
        />
      )}
    </>
  );
}

export default memo(Sidebar);

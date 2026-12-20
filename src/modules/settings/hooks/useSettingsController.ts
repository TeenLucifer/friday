import { useEffect, useState } from 'react';

import type { SettingsMainTab } from '@/shared/types';

type UseSettingsControllerArgs = {
  isOpen: boolean;
  initialTab: string;
};

export type SettingsTabId = SettingsMainTab | 'nodes';

const KNOWN_MAIN_TABS: SettingsTabId[] = ['appearance', 'nodes', 'im'];

function normalizeMainTab(tab: string): SettingsTabId {
  return KNOWN_MAIN_TABS.includes(tab as SettingsTabId) ? (tab as SettingsTabId) : 'appearance';
}

/** Used by Settings to manage the active settings dialog section. */
export function useSettingsController({ isOpen, initialTab }: UseSettingsControllerArgs) {
  // Tracks which section is shown inside the settings dialog.
  const [activeTab, setActiveTab] = useState<SettingsTabId>(() => normalizeMainTab(initialTab));

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(normalizeMainTab(initialTab));
  }, [isOpen, initialTab]);

  return {
    activeTab,
    setActiveTab,
  };
}

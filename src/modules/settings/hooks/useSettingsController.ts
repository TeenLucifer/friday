import { useCallback, useEffect, useState } from 'react';

import {
  readUserPreference,
  writeUserPreferences,
} from '@/shared/userSettings';
import type { SettingsMainTab } from '@/shared/types';

type UseSettingsControllerArgs = {
  isOpen: boolean;
  initialTab: string;
};

type ClaudeSettingsStorage = {
  allowedTools?: string[];
  disallowedTools?: string[];
  skipPermissions?: boolean;
};

export type SettingsTabId = SettingsMainTab | 'nodes';

const KNOWN_MAIN_TABS: SettingsTabId[] = ['appearance', 'nodes', 'im'];

function normalizeMainTab(tab: string): SettingsTabId {
  return KNOWN_MAIN_TABS.includes(tab as SettingsTabId) ? (tab as SettingsTabId) : 'appearance';
}

function readSkipPermissions(): boolean {
  const stored = readUserPreference<ClaudeSettingsStorage>('claudePermissions', {});
  return Boolean(stored.skipPermissions);
}

/** Used by Settings to manage active tab and Claude CLI permission mode. */
export function useSettingsController({ isOpen, initialTab }: UseSettingsControllerArgs) {
  // Tracks which section is shown inside the settings dialog.
  const [activeTab, setActiveTab] = useState<SettingsTabId>(() => normalizeMainTab(initialTab));
  // Tracks whether new Claude CLI terminals launch with --dangerously-skip-permissions.
  const [claudeSkipPermissions, setClaudeSkipPermissionsState] = useState<boolean>(readSkipPermissions);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(normalizeMainTab(initialTab));
    setClaudeSkipPermissionsState(readSkipPermissions());
  }, [isOpen, initialTab]);

  const setClaudeSkipPermissions = useCallback((value: boolean) => {
    setClaudeSkipPermissionsState(value);
    const current = readUserPreference<ClaudeSettingsStorage>('claudePermissions', {});
    writeUserPreferences({
      claudePermissions: {
        allowedTools: Array.isArray(current.allowedTools) ? current.allowedTools : [],
        disallowedTools: Array.isArray(current.disallowedTools) ? current.disallowedTools : [],
        skipPermissions: value,
      },
    });
  }, []);

  return {
    activeTab,
    setActiveTab,
    claudeSkipPermissions,
    setClaudeSkipPermissions,
  };
}

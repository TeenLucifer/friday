import { useCallback, useEffect, useState } from 'react';

import {
  readCodeEditorSettings,
  writeCodeEditorSettings,
} from '@/shared/codeEditorSettings';
import {
  readUserPreference,
  writeUserPreferences,
} from '@/shared/userSettings';
import type {
  CodeEditorSettingsState,
  SettingsMainTab,
} from '@/shared/types';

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

const KNOWN_MAIN_TABS: SettingsTabId[] = ['appearance', 'nodes', 'im', 'about'];

function normalizeMainTab(tab: string): SettingsTabId {
  return KNOWN_MAIN_TABS.includes(tab as SettingsTabId) ? (tab as SettingsTabId) : 'appearance';
}

function readSkipPermissions(): boolean {
  const stored = readUserPreference<ClaudeSettingsStorage>('claudePermissions', {});
  return Boolean(stored.skipPermissions);
}

/** Used by Settings to manage active tab, editor preferences and Claude CLI permission mode. */
export function useSettingsController({ isOpen, initialTab }: UseSettingsControllerArgs) {
  // Tracks which section is shown inside the settings dialog.
  const [activeTab, setActiveTab] = useState<SettingsTabId>(() => normalizeMainTab(initialTab));
  // Tracks live editor preferences synced to localStorage and the active editor instances.
  const [codeEditorSettings, setCodeEditorSettings] = useState<CodeEditorSettingsState>(() => readCodeEditorSettings());
  // Tracks whether new Claude CLI terminals launch with --dangerously-skip-permissions.
  const [claudeSkipPermissions, setClaudeSkipPermissionsState] = useState<boolean>(readSkipPermissions);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(normalizeMainTab(initialTab));
    setCodeEditorSettings(readCodeEditorSettings());
    setClaudeSkipPermissionsState(readSkipPermissions());
  }, [isOpen, initialTab]);

  const updateCodeEditorSetting = useCallback(
    <K extends keyof CodeEditorSettingsState>(key: K, value: CodeEditorSettingsState[K]) => {
      const next: CodeEditorSettingsState = {
        ...readCodeEditorSettings(),
        [key]: value,
      };
      writeCodeEditorSettings(next);
      setCodeEditorSettings(next);
    },
    [],
  );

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
    codeEditorSettings,
    updateCodeEditorSetting,
    claudeSkipPermissions,
    setClaudeSkipPermissions,
  };
}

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
  ProjectSortOrder,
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

const KNOWN_MAIN_TABS: SettingsMainTab[] = ['appearance', 'im', 'about'];

function normalizeMainTab(tab: string): SettingsMainTab {
  return KNOWN_MAIN_TABS.includes(tab as SettingsMainTab) ? (tab as SettingsMainTab) : 'appearance';
}

function readSkipPermissions(): boolean {
  const stored = readUserPreference<ClaudeSettingsStorage>('claudePermissions', {});
  return Boolean(stored.skipPermissions);
}

/** Used by Settings to manage active tab, editor preferences, project sorting and Claude CLI permission mode. */
export function useSettingsController({ isOpen, initialTab }: UseSettingsControllerArgs) {
  // Tracks which section is shown inside the settings dialog.
  const [activeTab, setActiveTab] = useState<SettingsMainTab>(() => normalizeMainTab(initialTab));
  // Tracks project ordering preference persisted in user preferences.
  const [projectSortOrder, setProjectSortOrderState] = useState<ProjectSortOrder>(
    () => readUserPreference<ProjectSortOrder>('projectSortOrder', 'name'),
  );
  // Tracks live editor preferences synced to localStorage and the active editor instances.
  const [codeEditorSettings, setCodeEditorSettings] = useState<CodeEditorSettingsState>(() => readCodeEditorSettings());
  // Tracks whether new Claude CLI terminals launch with --dangerously-skip-permissions.
  const [claudeSkipPermissions, setClaudeSkipPermissionsState] = useState<boolean>(readSkipPermissions);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(normalizeMainTab(initialTab));
    setProjectSortOrderState(readUserPreference<ProjectSortOrder>('projectSortOrder', 'name'));
    setCodeEditorSettings(readCodeEditorSettings());
    setClaudeSkipPermissionsState(readSkipPermissions());
  }, [isOpen, initialTab]);

  const setProjectSortOrder = useCallback((value: ProjectSortOrder) => {
    setProjectSortOrderState(value);
    writeUserPreferences({ projectSortOrder: value });
  }, []);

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
    projectSortOrder,
    setProjectSortOrder,
    codeEditorSettings,
    updateCodeEditorSetting,
    claudeSkipPermissions,
    setClaudeSkipPermissions,
  };
}

import { useTranslation } from 'react-i18next';

import { useTheme } from '@/shared/context/ThemeContext';
import type { CodeEditorSettingsState, ThemeMode } from '@/shared/types';
import { LanguageSelector } from '@/modules/i18n';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';

type AppearanceSettingsTabProps = {
  codeEditorSettings: CodeEditorSettingsState;
  onCodeEditorWordWrapChange: (value: boolean) => void;
  onCodeEditorLineNumbersChange: (value: boolean) => void;
  onCodeEditorFontSizeChange: (value: string) => void;
  onCodeEditorVimModeChange: (value: boolean) => void;
  claudeSkipPermissions: boolean;
  onClaudeSkipPermissionsChange: (value: boolean) => void;
};

/** Rendered by Settings for the "appearance" tab, covering theme, editor and terminal preferences. */
export default function AppearanceSettingsTab({
  codeEditorSettings,
  onCodeEditorWordWrapChange,
  onCodeEditorLineNumbersChange,
  onCodeEditorFontSizeChange,
  onCodeEditorVimModeChange,
  claudeSkipPermissions,
  onClaudeSkipPermissionsChange,
}: AppearanceSettingsTabProps) {
  const { t } = useTranslation('settings');
  const { themeMode, setThemeMode } = useTheme();

  return (
    <div className="space-y-8">
      <SettingsSection title={t('appearanceSettings.theme.label')}>
        <SettingsCard divided>
          <SettingsRow
            label={t('appearanceSettings.theme.label')}
            description={t('appearanceSettings.theme.description')}
          >
            <select
              value={themeMode}
              onChange={(event) => setThemeMode(event.target.value as ThemeMode)}
              aria-label={t('appearanceSettings.theme.label')}
              className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-36"
            >
              <option value="light">{t('appearanceSettings.theme.light')}</option>
              <option value="dark">{t('appearanceSettings.theme.dark')}</option>
              <option value="system">{t('appearanceSettings.theme.system')}</option>
            </select>
          </SettingsRow>
          <LanguageSelector />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('appearanceSettings.codeEditor.title')}>
        <SettingsCard divided>
          <SettingsRow
            label={t('appearanceSettings.codeEditor.wordWrap.label')}
            description={t('appearanceSettings.codeEditor.wordWrap.description')}
          >
            <SettingsToggle
              checked={codeEditorSettings.wordWrap}
              onChange={onCodeEditorWordWrapChange}
              ariaLabel={t('appearanceSettings.codeEditor.wordWrap.label')}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.codeEditor.lineNumbers.label')}
            description={t('appearanceSettings.codeEditor.lineNumbers.description')}
          >
            <SettingsToggle
              checked={codeEditorSettings.lineNumbers}
              onChange={onCodeEditorLineNumbersChange}
              ariaLabel={t('appearanceSettings.codeEditor.lineNumbers.label')}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.codeEditor.vimMode.label', { defaultValue: 'Vim keybindings' })}
            description={t('appearanceSettings.codeEditor.vimMode.description', { defaultValue: 'Enable Vim editing motions in source files.' })}
          >
            <SettingsToggle
              checked={codeEditorSettings.vimMode ?? true}
              onChange={onCodeEditorVimModeChange}
              ariaLabel={t('appearanceSettings.codeEditor.vimMode.label', { defaultValue: 'Vim keybindings' })}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.codeEditor.fontSize.label')}
            description={t('appearanceSettings.codeEditor.fontSize.description')}
          >
            <select
              value={codeEditorSettings.fontSize}
              onChange={(event) => onCodeEditorFontSizeChange(event.target.value)}
              className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-28"
            >
              <option value="10">10px</option>
              <option value="11">11px</option>
              <option value="12">12px</option>
              <option value="13">13px</option>
              <option value="14">14px</option>
              <option value="15">15px</option>
              <option value="16">16px</option>
              <option value="18">18px</option>
              <option value="20">20px</option>
            </select>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('terminalSettings.title', { defaultValue: 'Terminal' })}>
        <SettingsCard>
          <SettingsRow
            label={t('terminalSettings.skipPermissions.label', { defaultValue: 'Claude CLI skip permissions' })}
            description={t('terminalSettings.skipPermissions.description', { defaultValue: 'Launch new Claude Code terminal sessions with --dangerously-skip-permissions.' })}
          >
            <SettingsToggle
              checked={claudeSkipPermissions}
              onChange={onClaudeSkipPermissionsChange}
              ariaLabel={t('terminalSettings.skipPermissions.label', { defaultValue: 'Claude CLI skip permissions' })}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}

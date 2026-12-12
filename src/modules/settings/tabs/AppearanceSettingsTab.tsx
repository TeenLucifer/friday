import { useTranslation } from 'react-i18next';

import { useTheme } from '@/shared/context/ThemeContext';
import type { CodeEditorSettingsState, ThemeMode } from '@/shared/types';
import { FridaySelect } from '@/shared/ui';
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
    <div className="space-y-6">
      <SettingsSection title={t('appearanceSettings.general', { defaultValue: '常规' })}>
        <SettingsCard divided>
          <SettingsRow label={t('appearanceSettings.theme.label')}>
            <FridaySelect
              value={themeMode}
              onChange={(value) => setThemeMode(value as ThemeMode)}
              ariaLabel={t('appearanceSettings.theme.label')}
              size="md"
              className="w-36"
              options={[
                { value: 'light', label: t('appearanceSettings.theme.light') },
                { value: 'dark', label: t('appearanceSettings.theme.dark') },
                { value: 'system', label: t('appearanceSettings.theme.system') },
              ]}
            />
          </SettingsRow>
          <LanguageSelector />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('appearanceSettings.codeEditor.title')}>
        <SettingsCard divided>
          <SettingsRow label={t('appearanceSettings.codeEditor.wordWrap.label')}>
            <SettingsToggle
              checked={codeEditorSettings.wordWrap}
              onChange={onCodeEditorWordWrapChange}
              ariaLabel={t('appearanceSettings.codeEditor.wordWrap.label')}
            />
          </SettingsRow>

          <SettingsRow label={t('appearanceSettings.codeEditor.lineNumbers.label')}>
            <SettingsToggle
              checked={codeEditorSettings.lineNumbers}
              onChange={onCodeEditorLineNumbersChange}
              ariaLabel={t('appearanceSettings.codeEditor.lineNumbers.label')}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.codeEditor.vimMode.label', { defaultValue: 'Vim 快捷键' })}
          >
            <SettingsToggle
              checked={codeEditorSettings.vimMode ?? true}
              onChange={onCodeEditorVimModeChange}
              ariaLabel={t('appearanceSettings.codeEditor.vimMode.label', { defaultValue: 'Vim 快捷键' })}
            />
          </SettingsRow>

          <SettingsRow label={t('appearanceSettings.codeEditor.fontSize.label')}>
            <FridaySelect
              value={codeEditorSettings.fontSize}
              onChange={onCodeEditorFontSizeChange}
              ariaLabel={t('appearanceSettings.codeEditor.fontSize.label')}
              size="md"
              className="w-28"
              options={[
                { value: '10', label: '10px' },
                { value: '11', label: '11px' },
                { value: '12', label: '12px' },
                { value: '13', label: '13px' },
                { value: '14', label: '14px' },
                { value: '15', label: '15px' },
                { value: '16', label: '16px' },
                { value: '18', label: '18px' },
                { value: '20', label: '20px' },
              ]}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('terminalSettings.title', { defaultValue: '终端' })}>
        <SettingsCard>
          <SettingsRow
            label={t('terminalSettings.skipPermissions.label', { defaultValue: 'Claude CLI 跳过权限确认' })}
            description="附带 --dangerously-skip-permissions 启动"
          >
            <SettingsToggle
              checked={claudeSkipPermissions}
              onChange={onClaudeSkipPermissionsChange}
              ariaLabel={t('terminalSettings.skipPermissions.label', { defaultValue: 'Claude CLI 跳过权限确认' })}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}

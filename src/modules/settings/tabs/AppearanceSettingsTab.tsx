import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { languages } from '@/modules/i18n';
import { useTheme } from '@/shared/context/ThemeContext';
import type { CodeEditorSettingsState, ThemeMode } from '@/shared/types';
import { FridaySelect } from '@/shared/ui';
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

/** Rendered by Settings for the "appearance" tab, covering theme, reduced motion, language, editor and terminal preferences. */
export default function AppearanceSettingsTab({
  codeEditorSettings,
  onCodeEditorWordWrapChange,
  onCodeEditorLineNumbersChange,
  onCodeEditorFontSizeChange,
  onCodeEditorVimModeChange,
  claudeSkipPermissions,
  onClaudeSkipPermissionsChange,
}: AppearanceSettingsTabProps) {
  const { i18n, t } = useTranslation('settings');
  const { themeMode, setThemeMode, reducedMotion, setReducedMotion } = useTheme();
  const languageOptions = useMemo(
    () => languages.map((lang) => ({ value: lang.value, label: lang.nativeName })),
    [],
  );
  const resolvedLanguage = useMemo(() => {
    const exact = languages.find((lang) => lang.value === i18n.language);
    if (exact) return exact.value;
    const prefix = (i18n.language || '').split('-')[0];
    return languages.find((lang) => lang.value.startsWith(prefix))?.value ?? languages[0]?.value ?? 'zh-CN';
  }, [i18n.language]);

  return (
    <div className="space-y-5">
      <SettingsSection title={t('appearanceSettings.general', { defaultValue: '常规' })}>
        <SettingsCard divided>
          <SettingsRow label={t('appearanceSettings.theme.label')}>
            <FridaySelect
              data-testid="settings-theme-select"
              value={themeMode}
              onChange={(value) => setThemeMode(value as ThemeMode)}
              ariaLabel={t('appearanceSettings.theme.label')}
              size="lg"
              className="w-[245px]"
              options={[
                { value: 'light', label: t('appearanceSettings.theme.light') },
                { value: 'dark', label: t('appearanceSettings.theme.dark') },
                { value: 'system', label: t('appearanceSettings.theme.system') },
              ]}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.reducedMotion.label', { defaultValue: '减少动态效果' })}
            description={t('appearanceSettings.reducedMotion.description', {
              defaultValue: '关闭过渡动效与脉冲动画，默认跟随系统偏好',
            })}
          >
            <SettingsToggle
              testId="settings-reduced-motion-toggle"
              checked={reducedMotion}
              onChange={setReducedMotion}
              ariaLabel={t('appearanceSettings.reducedMotion.label', { defaultValue: '减少动态效果' })}
            />
          </SettingsRow>

          <SettingsRow
            label={t('account.languageLabel', { defaultValue: '界面语言' })}
            description={t('account.languageDescription', { defaultValue: '切换应用界面显示语言' })}
          >
            <FridaySelect
              data-testid="settings-language-select"
              value={resolvedLanguage}
              onChange={(value) => {
                void i18n.changeLanguage(value);
              }}
              ariaLabel={t('account.languageLabel', { defaultValue: '界面语言' })}
              size="lg"
              className="w-[245px]"
              options={languageOptions}
            />
          </SettingsRow>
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
              data-testid="settings-font-size-select"
              value={codeEditorSettings.fontSize}
              onChange={onCodeEditorFontSizeChange}
              ariaLabel={t('appearanceSettings.codeEditor.fontSize.label')}
              size="lg"
              className="w-[245px]"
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
            description={t('terminalSettings.skipPermissions.description', {
              defaultValue: '附带 --dangerously-skip-permissions 启动',
            })}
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

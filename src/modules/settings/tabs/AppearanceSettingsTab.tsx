import { useTranslation } from 'react-i18next';

import { useTheme } from '@/shared/context/ThemeContext';
import type { ThemeMode } from '@/shared/types';
import { FridaySelect } from '@/shared/ui';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';

type AppearanceSettingsTabProps = {
  claudeSkipPermissions: boolean;
  onClaudeSkipPermissionsChange: (value: boolean) => void;
};

/** Rendered by Settings for the "appearance" tab, covering theme, reduced motion and terminal preferences. */
export default function AppearanceSettingsTab({
  claudeSkipPermissions,
  onClaudeSkipPermissionsChange,
}: AppearanceSettingsTabProps) {
  const { t } = useTranslation('settings');
  const { themeMode, setThemeMode, reducedMotion, setReducedMotion } = useTheme();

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

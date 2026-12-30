import { useTranslation } from 'react-i18next';

import { APP_VERSION } from '@/shared/constants';
import { cn } from '@/shared/utils';
import type { SettingsTabId } from '@/modules/settings/hooks/useSettingsController';

export type SettingsDialogTabId = SettingsTabId | 'readiness';

type SettingsSidebarProps = {
  activeTab: SettingsDialogTabId;
  onChange: (tab: SettingsDialogTabId) => void;
  /** Render version footer inline when SettingsSidebar is mounted standalone (Settings modal renders a unified bottom footer). */
  showFooter?: boolean;
};

type NavItem = {
  id: SettingsDialogTabId;
  labelKey: string;
  defaultLabel: string;
};

const NAV_ITEMS: NavItem[] = [
  { id: 'appearance', labelKey: 'mainTabs.appearance', defaultLabel: '外观' },
  { id: 'readiness', labelKey: 'mainTabs.readiness', defaultLabel: '引擎就绪' },
  { id: 'nodes', labelKey: 'mainTabs.nodes', defaultLabel: '远程机器' },
  { id: 'im', labelKey: 'mainTabs.im', defaultLabel: '飞书 IM' },
];

/** Horizontal 51px top tab bar switching between the settings dialog's sections (外观 | 引擎就绪 | 远程机器 | 飞书 IM). */
export default function SettingsSidebar({
  activeTab,
  onChange,
  showFooter = true,
}: SettingsSidebarProps) {
  const { t } = useTranslation('settings');

  return (
    <div
      data-testid="settings-tab-bar"
      className="flex h-[51px] flex-shrink-0 items-center justify-between gap-4 border-b border-[var(--surface-divider)] bg-[var(--surface-sidebar)] px-[26px] dark:border-[var(--surface-hairline)]"
    >
      <nav
        role="tablist"
        aria-label={t('title', { defaultValue: '设置' })}
        className="scrollbar-hide flex h-full min-w-0 items-center gap-[26px] overflow-x-auto"
      >
        {NAV_ITEMS.map((item) => {
          const isActive = activeTab === item.id;

          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              data-testid={`settings-tab-${item.id}`}
              data-selected={isActive ? 'true' : undefined}
              onClick={() => onChange(item.id)}
              className={cn(
                'relative inline-flex h-[50px] shrink-0 items-center whitespace-nowrap text-[15px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                isActive
                  ? 'font-semibold text-foreground shadow-[inset_0_-3px_0_var(--gba-brand)]'
                  : 'font-normal text-muted-foreground hover:text-foreground',
              )}
            >
              {t(item.labelKey, { defaultValue: item.defaultLabel })}
            </button>
          );
        })}
      </nav>

      {showFooter && (
        <div
          data-testid="settings-footer-version"
          className="hidden shrink-0 text-[11px] text-muted-foreground/80 sm:block"
        >
          {APP_VERSION ? `FRIDAY ${APP_VERSION}` : 'FRIDAY'} · AGPL-3.0-or-later
        </div>
      )}
    </div>
  );
}

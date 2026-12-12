import { Info, MessageSquare, Palette, Server } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/shared/utils';
import { PillBar, Pill } from '@/shared/ui';
import type { SettingsTabId } from '@/modules/settings/hooks/useSettingsController';

type SettingsSidebarProps = {
  activeTab: SettingsTabId;
  onChange: (tab: SettingsTabId) => void;
};

type NavItem = {
  id: SettingsTabId;
  labelKey: string;
  defaultLabel: string;
  icon: typeof Palette;
};

const NAV_ITEMS: NavItem[] = [
  { id: 'appearance', labelKey: 'mainTabs.appearance', defaultLabel: '外观', icon: Palette },
  { id: 'nodes', labelKey: 'mainTabs.nodes', defaultLabel: '远程机器', icon: Server },
  { id: 'im', labelKey: 'mainTabs.im', defaultLabel: '飞书 IM', icon: MessageSquare },
  { id: 'about', labelKey: 'mainTabs.about', defaultLabel: '关于', icon: Info },
];

/** Rendered by Settings to switch between the settings dialog's sections. */
export default function SettingsSidebar({ activeTab, onChange }: SettingsSidebarProps) {
  const { t } = useTranslation('settings');

  return (
    <>
      <aside className="hidden w-52 flex-shrink-0 border-r border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] md:flex md:flex-col">
        <nav className="flex flex-col gap-1 p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;

            return (
              <button
                key={item.id}
                data-testid={`settings-tab-${item.id}`}
                onClick={() => onChange(item.id)}
                className={cn(
                  'flex items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium transition-colors duration-150',
                  isActive
                    ? 'bg-[var(--surface-active)] text-foreground'
                    : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground',
                )}
              >
                <Icon className="h-4 w-4 flex-shrink-0" />
                {t(item.labelKey, { defaultValue: item.defaultLabel })}
              </button>
            );
          })}
        </nav>
      </aside>

      <div className="flex-shrink-0 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-3 py-2 md:hidden">
        <PillBar className="scrollbar-hide w-full overflow-x-auto">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;

            return (
              <Pill
                key={item.id}
                isActive={activeTab === item.id}
                onClick={() => onChange(item.id)}
                className="flex-shrink-0"
              >
                <Icon className="h-3.5 w-3.5" />
                {t(item.labelKey, { defaultValue: item.defaultLabel })}
              </Pill>
            );
          })}
        </PillBar>
      </div>
    </>
  );
}

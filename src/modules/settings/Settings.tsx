import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { NodeManagerContent } from '@/modules/nodes';
import { APP_VERSION } from '@/shared/constants';
import { Button, PixelCloseIcon } from '@/shared/ui';
import SettingsSidebar from '@/modules/settings/SettingsSidebar';
import AppearanceSettingsTab from '@/modules/settings/tabs/AppearanceSettingsTab';
import ImBridgeSettingsTab from '@/modules/settings/tabs/ImBridgeSettingsTab';
import { useSettingsController } from '@/modules/settings/hooks/useSettingsController';

type SettingsProps = {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: string;
};

/** Exported as the settings module's public entry point and rendered by the sidebar module as its settings dialog. */
function Settings({ isOpen, onClose, initialTab = 'appearance' }: SettingsProps) {
  const { t } = useTranslation('settings');
  const {
    activeTab,
    setActiveTab,
    codeEditorSettings,
    updateCodeEditorSetting,
    claudeSkipPermissions,
    setClaudeSkipPermissions,
  } = useSettingsController({
    isOpen,
    initialTab,
  });
  const [nodesRefreshing, setNodesRefreshing] = useState(false);
  const [nodesRefreshTrigger, setNodesRefreshTrigger] = useState(0);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('[data-escape-layer="friday-select"]')) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onClose();
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isOpen, onClose]);

  const backdropMouseDownRef = useRef(false);

  const handleBackdropMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    backdropMouseDownRef.current = event.target === event.currentTarget;
  }, []);

  const handleBackdropClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const startedOnBackdrop = backdropMouseDownRef.current;
      backdropMouseDownRef.current = false;
      if (startedOnBackdrop && event.target === event.currentTarget) {
        onClose();
      }
    },
    [onClose],
  );

  if (!isOpen) {
    return null;
  }

  return (
    <div
      data-friday-scrim="true"
      className="modal-backdrop fixed inset-0 z-[9999] flex items-center justify-center bg-[var(--surface-scrim)] backdrop-blur-[2px] md:p-0"
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('title')}
        data-testid="settings-modal-dialog"
        className="friday-gba-modal friday-gba-step-enter flex h-full w-full flex-col overflow-hidden border border-[var(--surface-hairline)] border-t-[3px] border-t-primary bg-[var(--surface-card)] dark:bg-[var(--surface-sidebar)] dark:shadow-2xl md:h-[640px] md:max-h-[calc(100vh-32px)] md:w-[820px] md:max-w-[calc(100vw-32px)]"
      >
        <div className="flex h-[58px] flex-shrink-0 items-center justify-between border-b border-[var(--surface-divider)] bg-[#F6F9FC] px-[26px] dark:border-[var(--surface-hairline)] dark:bg-[var(--surface-sidebar)]">
          <h2 className="text-[18px] font-semibold text-foreground">{t('title')}</h2>
          <Button
            variant="ghost"
            size="sm"
            onClick={onClose}
            aria-label="关闭设置"
            className="h-8 w-8 touch-manipulation p-0 text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <PixelCloseIcon className="h-4 w-4" />
          </Button>
        </div>

        <SettingsSidebar activeTab={activeTab} onChange={setActiveTab} showFooter={false} />

        <main className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden bg-[var(--surface-card)] dark:bg-[var(--surface-chat)]">
          <div
            key={activeTab}
            data-testid="settings-modal-content"
            className="settings-content-enter min-w-0 space-y-5 overflow-x-hidden px-[26px] py-5 pb-safe-area-inset-bottom"
          >
            {activeTab === 'appearance' && (
              <AppearanceSettingsTab
                codeEditorSettings={codeEditorSettings}
                onCodeEditorWordWrapChange={(value) => updateCodeEditorSetting('wordWrap', value)}
                onCodeEditorLineNumbersChange={(value) => updateCodeEditorSetting('lineNumbers', value)}
                onCodeEditorFontSizeChange={(value) => updateCodeEditorSetting('fontSize', value)}
                onCodeEditorVimModeChange={(value) => updateCodeEditorSetting('vimMode', value)}
                claudeSkipPermissions={claudeSkipPermissions}
                onClaudeSkipPermissionsChange={setClaudeSkipPermissions}
              />
            )}

            {activeTab === 'nodes' && (
              <div data-testid="settings-nodes-tab" className="space-y-3">
                <div className="flex items-center justify-end">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setNodesRefreshTrigger((prev) => prev + 1)}
                    title="刷新远程机器状态"
                    aria-label="刷新远程机器状态"
                    className="friday-gba-btn-secondary h-7 w-7 bg-[var(--surface-bubble)] p-0 text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${nodesRefreshing ? 'animate-spin' : ''}`} />
                  </Button>
                </div>
                <NodeManagerContent
                  isActive={isOpen && activeTab === 'nodes'}
                  onRefreshingChange={setNodesRefreshing}
                  refreshTrigger={nodesRefreshTrigger}
                />
              </div>
            )}

            {activeTab === 'im' && <ImBridgeSettingsTab />}
          </div>
        </main>

        <div
          data-testid="settings-footer-version"
          className="flex-shrink-0 border-t border-[var(--surface-divider)] bg-[#F6F9FC] px-[26px] py-2.5 text-[12px] text-muted-foreground dark:border-[var(--surface-hairline)] dark:bg-[var(--surface-sidebar)] dark:text-muted-foreground/85"
        >
          {APP_VERSION ? `FRIDAY ${APP_VERSION}` : 'FRIDAY'} · AGPL-3.0-or-later
        </div>
      </div>
    </div>
  );
}

export default Settings;

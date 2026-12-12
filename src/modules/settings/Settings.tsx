import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { NodeManagerContent } from '@/modules/nodes';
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
      if (event.key !== 'Escape' || document.querySelector('[data-escape-layer]')) {
        return;
      }
      onClose();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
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
      className="modal-backdrop fixed inset-0 z-[9999] flex items-center justify-center bg-black/55 backdrop-blur-[2px] md:p-4"
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('title')}
        data-testid="settings-modal-dialog"
        className="friday-gba-modal friday-gba-step-enter flex h-full w-full flex-col overflow-hidden border border-[var(--surface-hairline)] border-t-[3px] border-t-primary bg-[var(--surface-sidebar)] shadow-2xl md:h-[min(640px,82vh)] md:max-w-3xl"
      >
        <div className="flex flex-shrink-0 items-center justify-between border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-4 py-3 md:px-5">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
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

        <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
          <SettingsSidebar activeTab={activeTab} onChange={setActiveTab} />

          <main className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden bg-[var(--surface-chat)]">
            <div key={activeTab} className="settings-content-enter min-w-0 space-y-6 overflow-x-hidden p-4 pb-safe-area-inset-bottom md:space-y-8 md:p-6">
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
        </div>
      </div>
    </div>
  );
}

export default Settings;

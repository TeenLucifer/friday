import { Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { APP_VERSION, CLOUDCLI_WORDMARK_FONT_FAMILY } from '@/shared/constants';

/** Rendered by Settings for the "about" tab, showing local workbench version and license info. */
export default function AboutTab() {
  const { t } = useTranslation('settings');

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-primary/90 shadow-sm">
          <Terminal className="h-5 w-5 text-primary-foreground" />
        </div>
        <div>
          <div className="flex items-center gap-2">
            <span
              className="text-base font-semibold text-foreground"
              style={{ fontFamily: CLOUDCLI_WORDMARK_FONT_FAMILY }}
            >
              FRIDAY Workbench
            </span>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              v{APP_VERSION}
            </span>
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {t('about.tagline')}
          </p>
        </div>
      </div>

      <div className="border-t border-border/50 pt-4">
        <p className="text-xs text-muted-foreground/60">
          {t('about.licensed')}
        </p>
      </div>
    </div>
  );
}

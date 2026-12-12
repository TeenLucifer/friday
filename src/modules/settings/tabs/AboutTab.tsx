import { useTranslation } from 'react-i18next';

import { APP_VERSION, CLOUDCLI_WORDMARK_FONT_FAMILY } from '@/shared/constants';
import { PixelPokeBallBrandMark } from '@/shared/ui';

/** Rendered by Settings for the "about" tab, showing local workbench version and license info. */
export default function AboutTab() {
  const { t } = useTranslation('settings');

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-[var(--surface-bubble)]">
          <PixelPokeBallBrandMark variant="color" className="h-6 w-6" />
        </div>
        <div>
          <div className="flex items-center gap-2">
            <span
              className="text-base font-semibold text-foreground"
              style={{ fontFamily: CLOUDCLI_WORDMARK_FONT_FAMILY }}
            >
              FRIDAY Workbench
            </span>
            <span className="rounded-full bg-[var(--surface-active)] px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              v{APP_VERSION}
            </span>
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {t('about.tagline')}
          </p>
        </div>
      </div>

      <div className="border-t border-[var(--surface-hairline)] pt-4">
        <p className="text-xs text-muted-foreground/70">
          {t('about.licensed')}
        </p>
      </div>
    </div>
  );
}

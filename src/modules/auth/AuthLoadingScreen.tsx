import { useTranslation } from 'react-i18next';

import { CLOUDCLI_WORDMARK_FONT_FAMILY } from '@/shared/constants';
import { PixelBusyMatrix, PixelPokeBallBrandMark } from '@/shared/ui';

/** Rendered by the auth module's ProtectedRoute while the initial auth status check is in flight. */
export default function AuthLoadingScreen() {
  const { t } = useTranslation('auth');
  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-[var(--surface-chat)] p-4">
      <div className="relative flex flex-col items-center text-center" role="status" aria-live="polite">
        <div className="friday-gba-card mb-4 flex h-14 w-14 items-center justify-center bg-[var(--surface-bubble)]">
          <PixelPokeBallBrandMark variant="color" className="h-8 w-8" />
        </div>

        <h1
          className="mb-3 text-xl font-bold tracking-tight text-foreground"
          style={{ fontFamily: CLOUDCLI_WORDMARK_FONT_FAMILY }}
        >
          FRIDAY
        </h1>
        <p className="sr-only">{t('misc.loadingState')}</p>
        <PixelBusyMatrix className="h-4 w-4 text-emerald-500" />
      </div>
    </div>
  );
}

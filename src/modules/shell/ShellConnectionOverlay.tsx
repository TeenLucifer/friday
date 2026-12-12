import { RotateCcw } from 'lucide-react';

import { PixelBusyMatrix } from '@/shared/ui';

type ShellConnectionOverlayProps = {
  mode: 'loading' | 'connect' | 'connecting' | 'error';
  description: string;
  loadingLabel: string;
  connectLabel: string;
  connectTitle: string;
  connectingLabel: string;
  errorMessage?: string | null;
  retryLabel?: string;
  onConnect: () => void;
};

/** Rendered by Shell on top of the terminal to show connect/loading/error state until the shell session is live. */
export default function ShellConnectionOverlay({
  mode,
  description,
  loadingLabel,
  connectLabel,
  connectTitle,
  connectingLabel,
  errorMessage,
  retryLabel = '重新连接',
  onConnect,
}: ShellConnectionOverlayProps) {
  if (mode === 'loading') {
    return (
      <div
        data-testid="shell-overlay-loading"
        className="absolute inset-0 z-20 flex items-center justify-center bg-[var(--surface-rail)]"
      >
        <div className="friday-gba-card inline-flex items-center gap-2.5 px-4 py-2.5 text-xs font-medium text-foreground">
          <PixelBusyMatrix className="h-3 w-3 shrink-0" />
          <span>{loadingLabel}</span>
        </div>
      </div>
    );
  }

  if (mode === 'error') {
    return (
      <div
        role="alert"
        data-testid="shell-overlay-error"
        className="absolute inset-0 z-20 flex items-center justify-center bg-[var(--surface-rail)] p-6"
      >
        <div className="friday-gba-modal friday-gba-step-enter w-full max-w-md p-5">
          <div className="space-y-3">
            <h3 className="text-sm font-semibold text-foreground">终端连接异常</h3>
            <p className="bg-destructive/10 px-3 py-2 text-xs leading-relaxed text-destructive">
              {errorMessage || description}
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                data-testid="shell-retry-btn"
                onClick={onConnect}
                className="friday-gba-btn-primary pointer-events-auto inline-flex min-h-8 cursor-pointer items-center justify-center gap-1.5 px-4 py-1.5 text-xs font-medium"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{retryLabel}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'connect') {
    return (
      <div
        data-testid="shell-overlay-connect"
        className="absolute inset-0 z-20 flex items-center justify-center bg-[var(--surface-rail)] p-6"
      >
        <div className="friday-gba-modal friday-gba-step-enter w-full max-w-md p-5">
          <div className="space-y-3">
            <h3 className="text-sm font-semibold text-foreground">等待连接</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
            <div className="flex items-center justify-end">
              <button
                type="button"
                onClick={onConnect}
                className="friday-gba-btn-primary pointer-events-auto inline-flex min-h-9 cursor-pointer items-center justify-center gap-2 px-4 py-1.5 text-xs font-medium"
                title={connectTitle}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="min-w-0 truncate">{connectLabel}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="shell-overlay-connecting"
      className="absolute inset-0 z-20 flex items-center justify-center bg-[var(--surface-rail)] p-6"
    >
      <div className="friday-gba-modal friday-gba-step-enter w-full max-w-md p-5">
        <div className="space-y-2.5">
          <div className="flex items-center gap-2.5 text-foreground">
            <PixelBusyMatrix className="h-3.5 w-3.5 shrink-0" />
            <span className="text-sm font-semibold">{connectingLabel}</span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
        </div>
      </div>
    </div>
  );
}

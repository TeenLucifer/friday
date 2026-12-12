import { AlertTriangle, Loader2, RotateCcw } from 'lucide-react';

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
        className="absolute inset-0 z-20 flex items-center justify-center bg-card/90"
      >
        <div className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
          <Loader2 className="h-4 w-4 animate-spin text-blue-600 dark:text-blue-300" aria-hidden="true" />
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
        className="absolute inset-0 z-20 flex items-center justify-center bg-card/95 p-6 backdrop-blur-[1px]"
      >
        <div className="flex w-full max-w-md flex-col items-center gap-3 rounded-lg border border-destructive/35 bg-card p-5 text-center shadow-sm">
          <div className="flex h-9 w-9 items-center justify-center rounded-full bg-destructive/10 text-destructive">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-semibold text-foreground">终端连接异常</p>
            <p className="max-w-md break-words text-xs leading-5 text-muted-foreground">
              {errorMessage || description}
            </p>
          </div>
          <button
            type="button"
            data-testid="shell-retry-btn"
            onClick={onConnect}
            className="pointer-events-auto inline-flex min-h-9 cursor-pointer items-center justify-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground shadow-sm transition-opacity hover:opacity-90"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{retryLabel}</span>
          </button>
        </div>
      </div>
    );
  }

  if (mode === 'connect') {
    return (
      <div
        data-testid="shell-overlay-connect"
        className="absolute inset-0 z-20 flex items-center justify-center bg-card/90 p-6"
      >
        <div className="flex w-full max-w-md flex-col items-center gap-3 text-center">
          <button
            type="button"
            onClick={onConnect}
            className="pointer-events-auto inline-flex min-h-12 w-full max-w-xs cursor-pointer items-center justify-center gap-2 rounded-md bg-emerald-600 px-5 py-3 text-base font-semibold text-white shadow-lg shadow-emerald-950/30 transition-colors hover:bg-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-300 focus:ring-offset-2 focus:ring-offset-card active:bg-emerald-700"
            title={connectTitle}
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            <span className="min-w-0 truncate">{connectLabel}</span>
          </button>
          <p className="max-w-md break-words px-2 text-sm leading-6 text-muted-foreground">{description}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="shell-overlay-connecting"
      className="absolute inset-0 z-20 flex items-center justify-center bg-card/90 p-6"
    >
      <div className="flex w-full max-w-md flex-col items-center gap-3 text-center">
        <div className="flex items-center justify-center gap-3 text-yellow-700 dark:text-yellow-300">
          <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
          <span className="text-base font-medium">{connectingLabel}</span>
        </div>
        <p className="max-w-md break-words px-2 text-sm leading-6 text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}

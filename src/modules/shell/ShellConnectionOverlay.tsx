import { RefreshCw, RotateCcw, TerminalSquare } from 'lucide-react';

import type { ShellHeadlessBusyLockInfo } from '@/modules/shell/hooks/useShellConnection';
import { PixelBusyMatrix } from '@/shared/ui';

type ShellConnectionOverlayProps = {
  mode: 'loading' | 'connect' | 'connecting' | 'error' | 'headless_busy';
  description: string;
  loadingLabel: string;
  connectLabel: string;
  connectTitle: string;
  connectingLabel: string;
  errorMessage?: string | null;
  retryLabel?: string;
  headlessBusyInfo?: ShellHeadlessBusyLockInfo | null;
  onConnect: () => void;
  onForceTakeover?: () => void;
  onRetryTakeover?: () => void;
};

function formatHeadlessProviderLabel(provider: string | null | undefined): string {
  const normalized = provider?.trim().toLowerCase();
  if (normalized === 'claude') return 'Claude';
  if (normalized === 'codex') return 'Codex';
  if (normalized === 'agy') return 'AGY';
  return provider?.trim() || '后台引擎';
}

/** Rendered by Shell on top of the terminal to show connect/loading/error/headless-takeover state until the shell session is live. */
export default function ShellConnectionOverlay({
  mode,
  description,
  loadingLabel,
  connectLabel,
  connectTitle,
  connectingLabel,
  errorMessage,
  retryLabel = '重新连接',
  headlessBusyInfo = null,
  onConnect,
  onForceTakeover,
  onRetryTakeover,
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

  if (mode === 'headless_busy') {
    const providerLabel = formatHeadlessProviderLabel(headlessBusyInfo?.provider);
    return (
      <div
        role="alert"
        data-testid="shell-overlay-headless-busy"
        className="absolute inset-0 z-20 flex items-center justify-center bg-[var(--surface-rail)] p-5"
      >
        <div className="friday-gba-modal friday-gba-step-enter w-full max-w-md p-5">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <PixelBusyMatrix className="h-3.5 w-3.5 shrink-0" />
              <h3 className="text-sm font-semibold text-foreground">后台任务执行中</h3>
              <span
                data-testid="shell-headless-provider-badge"
                className="rounded-sm bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-primary dark:text-[var(--gba-blue)]"
              >
                {providerLabel}
              </span>
            </div>

            <p className="rounded-sm border border-[color-mix(in_srgb,#f59e0b_32%,transparent)] bg-[color-mix(in_srgb,#f59e0b_10%,transparent)] px-3 py-2 text-xs leading-relaxed text-foreground">
              {headlessBusyInfo?.message
                || '该员工当前正在后台执行任务，接管交互终端将先中断当前后台回合，再自动续接原会话。'}
            </p>

            {headlessBusyInfo?.sessionId && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                <span>会话</span>
                <code className="rounded-sm bg-[var(--surface-bubble)] px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                  {headlessBusyInfo.sessionId}
                </code>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                data-testid="shell-headless-retry-btn"
                onClick={() => (onRetryTakeover ?? onConnect)()}
                className="friday-gba-btn-secondary pointer-events-auto inline-flex min-h-8 cursor-pointer items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>稍后重试</span>
              </button>
              <button
                type="button"
                data-testid="shell-headless-takeover-btn"
                onClick={() => (onForceTakeover ?? onConnect)()}
                className="friday-gba-btn-primary pointer-events-auto inline-flex min-h-8 cursor-pointer items-center justify-center gap-1.5 px-3.5 py-1.5 text-xs font-medium"
              >
                <TerminalSquare className="h-3.5 w-3.5" aria-hidden="true" />
                <span>停止后台并接管终端</span>
              </button>
            </div>
          </div>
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

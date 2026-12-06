import { useCallback, useState, type ErrorInfo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ErrorBoundary as ReactErrorBoundary,
  type FallbackProps,
} from 'react-error-boundary';

type ErrorFallbackProps = FallbackProps & {
  showDetails: boolean;
  componentStack: string | null;
  onReload?: () => void;
};

type WorkspaceErrorBoundaryProps = {
  children: ReactNode;
  showDetails?: boolean;
  onRetry?: () => void;
  onReload?: () => void;
  resetKeys?: unknown[];
};

const CHUNK_LOAD_ERROR_PATTERN =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading (?:CSS )?chunk [\w-]+ failed/i;

/** Detects stale-asset dynamic import failures after a frontend rebuild so we can prompt a page reload. */
export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof Error) {
    if (error.name === 'ChunkLoadError') return true;
    if (CHUNK_LOAD_ERROR_PATTERN.test(error.message)) return true;
  }
  return CHUNK_LOAD_ERROR_PATTERN.test(String(error));
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }

  return String(error);
}

function ErrorFallback({
  error,
  resetErrorBoundary,
  showDetails,
  componentStack,
  onReload,
}: ErrorFallbackProps) {
  const { t } = useTranslation();
  const isStaleChunk = isChunkLoadError(error);

  const handleReload = () => {
    if (onReload) {
      onReload();
      return;
    }
    window.location.reload();
  };

  if (isStaleChunk) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-8 text-center">
        <div className="max-w-md rounded-lg border border-amber-500/35 bg-amber-500/10 p-6 text-left">
          <h3 className="text-sm font-medium text-foreground">前端版本已更新，请刷新页面</h3>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            工作台已完成重新构建，当前页面缓存的旧资源文件已失效。刷新页面即可加载最新版本并恢复预览。
          </p>
          {showDetails && (
            <details className="mt-3">
              <summary className="cursor-pointer font-mono text-xs text-muted-foreground">
                {t('misc.errorDetails')}
              </summary>
              <pre className="mt-2 max-h-40 overflow-auto rounded bg-muted p-2 text-xs text-foreground">
                {formatError(error)}
                {componentStack}
              </pre>
            </details>
          )}
          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              onClick={handleReload}
              className="rounded bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 focus:outline-none focus:ring-2 focus:ring-primary"
            >
              立即刷新
            </button>
            <button
              type="button"
              onClick={resetErrorBoundary}
              className="rounded border border-border bg-card px-3 py-1.5 text-xs text-foreground hover:bg-accent focus:outline-none"
            >
              重试
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center justify-center p-8 text-center">
      <div className="max-w-md rounded-lg border border-red-200 bg-red-50 p-6">
        <div className="mb-4 flex items-center">
          <div className="flex-shrink-0">
            <svg className="h-5 w-5 text-red-400" viewBox="0 0 20 20" fill="currentColor">
              <path
                fillRule="evenodd"
                d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z"
                clipRule="evenodd"
              />
            </svg>
          </div>
          <h3 className="ml-3 text-sm font-medium text-red-800">{t('misc.errorTitle')}</h3>
        </div>
        <div className="text-sm text-red-700">
          <p className="mb-2">{t('misc.errorDescription')}</p>
          {showDetails && (
            <details className="mt-4">
              <summary className="cursor-pointer font-mono text-xs">{t('misc.errorDetails')}</summary>
              <pre className="mt-2 max-h-40 overflow-auto rounded bg-red-100 p-2 text-xs">
                {formatError(error)}
                {componentStack}
              </pre>
            </details>
          )}
        </div>
        <div className="mt-4">
          <button
            type="button"
            onClick={resetErrorBoundary}
            className="rounded bg-red-600 px-4 py-2 text-sm text-white hover:bg-red-700 focus:outline-none focus:ring-2 focus:ring-red-500"
          >
            Try Again
          </button>
        </div>
      </div>
    </div>
  );
}

/** Wraps dock panels in WorkspaceMain so a render error cannot take down the whole workspace. */
function WorkspaceErrorBoundary({
  children,
  showDetails = false,
  onRetry = undefined,
  onReload = undefined,
  resetKeys = undefined,
}: WorkspaceErrorBoundaryProps) {
  const [componentStack, setComponentStack] = useState<string | null>(null);

  const handleError = useCallback((error: Error, errorInfo: ErrorInfo) => {
    console.error('ErrorBoundary caught an error:', error, errorInfo);
    // Keep component stack for optional debug rendering in fallback UI.
    setComponentStack(errorInfo?.componentStack ?? null);
  }, []);

  const handleReset = useCallback(() => {
    setComponentStack(null);
    onRetry?.();
  }, [onRetry]);

  const renderFallback = useCallback(
    ({ error, resetErrorBoundary }: FallbackProps) => (
      <ErrorFallback
        error={error}
        resetErrorBoundary={resetErrorBoundary}
        showDetails={showDetails}
        componentStack={componentStack}
        onReload={onReload}
      />
    ),
    [showDetails, componentStack, onReload],
  );

  return (
    <ReactErrorBoundary
      fallbackRender={renderFallback}
      onError={handleError}
      onReset={handleReset}
      resetKeys={resetKeys}
    >
      {children}
    </ReactErrorBoundary>
  );
}

export default WorkspaceErrorBoundary;

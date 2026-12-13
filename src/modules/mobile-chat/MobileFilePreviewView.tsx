import { memo, useMemo, useState } from 'react';
import { ChevronLeft, WrapText } from 'lucide-react';

import {
  clearReadOnlyViewerProjectCache,
  detectReadOnlyFileKind,
  FileReadOnlyViewer,
} from '@/modules/code-editor';
import { useNodes } from '@/modules/nodes';
import { getCurrentSelfPeerId, normalizePeerId } from '@/shared/nodeRouting';

export type MobileFilePreviewViewProps = {
  filePath: string;
  nodeId: string;
  title: string;
  onBack: () => void;
};

/** Clears the cached project root lookup map (used by unit tests between cases). */
export function clearMobileFilePreviewProjectCache(): void {
  clearReadOnlyViewerProjectCache();
}

/**
 * Full-screen mobile read-only file preview page (unified on `FileReadOnlyViewer` in v3.5.0):
 * - Reuses the shared pure read-only renderer for Markdown (GFM + KaTeX + Mermaid + local auth images),
 *   syntax-highlighted code (with mobile soft-wrap toggle), image lightbox, PDF, audio/video native players,
 *   and unknown binary download fallback — zero desktop "Terminal Edit" CTA on mobile.
 * - Preserves mobile safe-area topbar, 44x44 touch back button, cross-node routing, and bottom safe-area inset.
 */
export const MobileFilePreviewView = memo(function MobileFilePreviewView({
  filePath,
  nodeId,
  title,
  onBack,
}: MobileFilePreviewViewProps) {
  const { selfPeerId: ctxSelfPeerId } = useNodes();
  const selfPeerId = ctxSelfPeerId || getCurrentSelfPeerId();
  const normalizedNodeId = normalizePeerId(nodeId, selfPeerId);

  // Toggles soft-wrap vs horizontal scroll for non-Markdown code/text files on narrow mobile screens.
  const [wrapLines, setWrapLines] = useState(true);

  const fileName = useMemo(
    () => title.trim() || filePath.replace(/\\/g, '/').split('/').pop() || filePath,
    [filePath, title],
  );
  const fileKind = useMemo(
    () => detectReadOnlyFileKind(fileName, filePath),
    [fileName, filePath],
  );
  const fileTarget = useMemo(
    () => ({
      name: fileName,
      path: filePath,
      nodeId: normalizedNodeId,
    }),
    [fileName, filePath, normalizedNodeId],
  );

  return (
    <div
      data-testid="mobile-file-preview-view"
      className="flex h-full w-full flex-col overflow-hidden bg-[var(--surface-chat)] text-foreground"
    >
      {/* Mobile Topbar with safe-area padding, 44x44 back button, and optional code wrap toggle */}
      <header
        data-testid="mobile-file-preview-topbar"
        className="shrink-0 border-b border-[var(--surface-divider)] bg-[var(--surface-card)] dark:border-transparent"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        <div className="flex h-12 items-center justify-between px-1">
          <button
            type="button"
            data-testid="mobile-file-preview-back"
            aria-label="返回"
            onClick={onBack}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-foreground active:bg-[var(--surface-hover)]"
          >
            <ChevronLeft className="h-6 w-6" />
          </button>

          <div className="flex min-w-0 flex-1 flex-col items-center justify-center px-2">
            <h1
              data-testid="mobile-file-preview-title"
              className="max-w-full truncate text-[16px] font-semibold leading-tight tracking-tight"
            >
              {fileName}
            </h1>
            <div className="max-w-full truncate text-[11px] leading-tight text-muted-foreground">
              {filePath}
            </div>
          </div>

          {fileKind === 'code' ? (
            <button
              type="button"
              data-testid="mobile-file-preview-wrap-toggle"
              aria-label={wrapLines ? '切换横向滚动' : '切换自动换行'}
              aria-pressed={wrapLines}
              onClick={() => setWrapLines((prev) => !prev)}
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full ${
                wrapLines ? 'text-[var(--gba-blue)]' : 'text-muted-foreground'
              }`}
            >
              <WrapText className="h-5 w-5" />
            </button>
          ) : (
            <span aria-hidden="true" className="h-11 w-11 shrink-0" />
          )}
        </div>
      </header>

      {/* Unified Read-Only Viewer Body (no onOpenInTerminal on mobile) */}
      <div
        className="min-h-0 flex-1 overflow-hidden"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
      >
        <FileReadOnlyViewer
          hideHeader
          wrapCodeLines={wrapLines}
          file={fileTarget}
          nodeId={normalizedNodeId}
        />
      </div>
    </div>
  );
});

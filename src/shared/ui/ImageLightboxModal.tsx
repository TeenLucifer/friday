import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, WheelEvent as ReactWheelEvent } from 'react';
import { Download, Minus, RotateCw } from 'lucide-react';

import { PixelCloseIcon, PixelPlusIcon } from '@/shared/ui/PixelIcons';

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;
const ZOOM_STEP = 0.25;

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));
}

export type ImageLightboxModalProps = {
  src: string;
  filename: string;
  onClose: () => void;
  testId?: string;
};

/**
 * Minimalist FRIDAY fullscreen image lightbox with zero top-bar chrome:
 * - Floating top-right close button (`Esc` / backdrop click also closes).
 * - Floating bottom pixel-styled toolbar: zoom out, clickable `%` reset, zoom in, `1:1` / `FIT` toggle, rotate 90°, download.
 * - Wheel zoom (0.25x–5x), drag-to-pan when zoomed (`scale > 1`), double-click `1x <-> 2x`, and keyboard shortcuts (`+`/`=`, `-`, `0`, `r`, `Esc`).
 */
export function ImageLightboxModal({
  src,
  filename,
  onClose,
  testId = 'group-chat-image-lightbox',
}: ImageLightboxModalProps) {
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [isActualSize, setIsActualSize] = useState(false);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);
  const didDragRef = useRef(false);

  const handleReset = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setIsActualSize(false);
  }, []);

  const handleZoomIn = useCallback(() => {
    setIsActualSize(false);
    setScale((prev) => clampZoom(prev + ZOOM_STEP));
  }, []);

  const handleZoomOut = useCallback(() => {
    setIsActualSize(false);
    setScale((prev) => {
      const next = clampZoom(prev - ZOOM_STEP);
      if (next <= 1) {
        setOffset({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  const handleRotate = useCallback(() => {
    setRotation((prev) => (prev + 90) % 360);
  }, []);

  const handleToggleActualSize = useCallback(() => {
    setIsActualSize((prev) => {
      const next = !prev;
      if (!next) {
        setScale(1);
        setOffset({ x: 0, y: 0 });
        return false;
      }
      const img = imgRef.current;
      let targetScale = 1;
      if (img && img.naturalWidth > 0 && img.naturalHeight > 0 && img.clientWidth > 0 && img.clientHeight > 0) {
        targetScale = clampZoom(Math.max(img.naturalWidth / img.clientWidth, img.naturalHeight / img.clientHeight));
      } else {
        targetScale = 2;
      }
      setScale(targetScale);
      setOffset({ x: 0, y: 0 });
      return true;
    });
  }, []);

  const handleDoubleClick = useCallback(() => {
    setIsActualSize(false);
    setOffset({ x: 0, y: 0 });
    setScale((prev) => (prev > 1.05 ? 1 : 2));
  }, []);

  const handleWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    setIsActualSize(false);
    setScale((prev) => {
      const next = clampZoom(prev * factor);
      if (next <= 1) {
        setOffset({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  const handleMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLImageElement>) => {
      if (event.button !== 0 || scale <= 1) return;
      event.preventDefault();
      event.stopPropagation();
      didDragRef.current = false;
      dragStartRef.current = {
        x: event.clientX,
        y: event.clientY,
        originX: offset.x,
        originY: offset.y,
      };
      setIsDragging(true);
    },
    [offset.x, offset.y, scale],
  );

  useEffect(() => {
    if (!isDragging) return undefined;
    const handleMouseMove = (event: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        didDragRef.current = true;
      }
      setOffset({ x: start.originX + dx, y: start.originY + dy });
    };
    const handleMouseUp = () => {
      setIsDragging(false);
      dragStartRef.current = null;
    };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDragging]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        handleZoomIn();
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        handleZoomOut();
      } else if (event.key === '0') {
        event.preventDefault();
        handleReset();
      } else if (event.key === 'r' || event.key === 'R') {
        event.preventDefault();
        handleRotate();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleReset, handleRotate, handleZoomIn, handleZoomOut, onClose]);

  const handleBackdropClick = () => {
    if (didDragRef.current) {
      didDragRef.current = false;
      return;
    }
    onClose();
  };

  const zoomPercent = Math.round(scale * 100);

  return (
    <div
      data-testid={testId}
      role="dialog"
      aria-modal="true"
      aria-label={`图片预览 ${filename}`}
      onClick={handleBackdropClick}
      onWheel={handleWheel}
      className="fixed inset-0 z-[10000] flex items-center justify-center overflow-hidden bg-black/85 p-6 backdrop-blur-sm select-none"
    >
      <button
        type="button"
        aria-label="关闭图片预览"
        title="关闭 (Esc)"
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        className="fixed right-4 top-4 z-20 flex h-8 w-8 items-center justify-center rounded-md border border-white/15 bg-black/60 text-white/85 backdrop-blur-md transition-colors hover:border-white/30 hover:bg-black/80 hover:text-white"
      >
        <PixelCloseIcon className="h-3.5 w-3.5" />
      </button>

      <div
        onClick={(event) => event.stopPropagation()}
        className="relative flex max-h-[86vh] max-w-[90vw] items-center justify-center"
      >
        <img
          ref={imgRef}
          src={src}
          alt={filename}
          draggable={false}
          data-testid="image-lightbox-img"
          data-zoom-scale={String(scale)}
          data-rotation={String(rotation)}
          onMouseDown={handleMouseDown}
          onDoubleClick={handleDoubleClick}
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale}) rotate(${rotation}deg)`,
          }}
          className={`max-h-[82vh] max-w-[88vw] rounded-lg border border-white/15 object-contain shadow-2xl ${
            isDragging ? 'cursor-grabbing' : scale > 1 ? 'cursor-grab' : 'cursor-zoom-in'
          } ${isDragging ? '' : 'transition-transform duration-150'}`}
        />
      </div>

      <div
        data-testid="image-lightbox-toolbar"
        onClick={(event) => event.stopPropagation()}
        className="fixed bottom-5 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-md border border-border/75 bg-card/90 px-2 py-1 text-foreground shadow-lg backdrop-blur-md"
      >
        <button
          type="button"
          aria-label="缩小"
          title="缩小 (-)"
          disabled={scale <= MIN_ZOOM}
          onClick={handleZoomOut}
          className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          data-testid="image-lightbox-zoom-level"
          aria-label="重置缩放"
          title="重置适应窗口 (0)"
          onClick={handleReset}
          className="font-pixel flex h-7 min-w-[48px] items-center justify-center rounded px-1.5 text-[10px] tabular-nums text-foreground transition-colors hover:bg-accent"
        >
          {zoomPercent}%
        </button>

        <button
          type="button"
          aria-label="放大"
          title="放大 (+)"
          disabled={scale >= MAX_ZOOM}
          onClick={handleZoomIn}
          className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
        >
          <PixelPlusIcon className="h-3.5 w-3.5" />
        </button>

        <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border/80" />

        <button
          type="button"
          data-testid="image-lightbox-actual-toggle"
          aria-label={isActualSize ? '适应窗口' : '1:1 原图'}
          title={isActualSize ? '适应窗口' : '1:1 原图'}
          aria-pressed={isActualSize}
          onClick={handleToggleActualSize}
          className={`font-pixel flex h-7 items-center justify-center rounded px-1.5 text-[10px] transition-colors ${
            isActualSize
              ? 'bg-primary/15 text-primary'
              : 'text-muted-foreground hover:bg-accent hover:text-foreground'
          }`}
        >
          {isActualSize ? 'FIT' : '1:1'}
        </button>

        <button
          type="button"
          aria-label="顺时针旋转 90°"
          title="旋转 90° (R)"
          onClick={handleRotate}
          className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <RotateCw className="h-3.5 w-3.5" />
        </button>

        <a
          href={src}
          download={filename || 'image.png'}
          aria-label="下载原图"
          title="下载原图"
          className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Download className="h-3.5 w-3.5" />
        </a>
      </div>
    </div>
  );
}

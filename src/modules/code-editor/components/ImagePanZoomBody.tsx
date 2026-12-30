import { Maximize, Maximize2, Minus, Plus, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  JSX,
  MouseEvent as ReactMouseEvent,
  SyntheticEvent,
  WheelEvent as ReactWheelEvent,
} from 'react';

export type ImagePanZoomBodyProps = {
  src: string;
  alt: string;
  onOpenLightbox?: () => void;
  onImageError?: () => void;
};

const MIN_SCALE = 0.25;
const MAX_SCALE = 5;
const BUTTON_ZOOM_STEP = 0.25;
const WHEEL_ZOOM_FACTOR = 0.15;

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(value.toFixed(2))));
}

function ImagePanZoomCanvas({
  src,
  alt,
  onOpenLightbox,
  onImageError,
}: ImagePanZoomBodyProps): JSX.Element {
  const [fitMode, setFitMode] = useState(true);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);

  const dragOriginRef = useRef<{
    clientX: number;
    clientY: number;
    startX: number;
    startY: number;
  } | null>(null);

  useEffect(() => {
    if (!dragging) return undefined;

    const handleWindowMouseMove = (event: MouseEvent) => {
      const origin = dragOriginRef.current;
      if (!origin) return;
      setOffset({
        x: origin.startX + (event.clientX - origin.clientX),
        y: origin.startY + (event.clientY - origin.clientY),
      });
    };

    const handleWindowMouseUp = () => {
      dragOriginRef.current = null;
      setDragging(false);
    };

    window.addEventListener('mousemove', handleWindowMouseMove);
    window.addEventListener('mouseup', handleWindowMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleWindowMouseMove);
      window.removeEventListener('mouseup', handleWindowMouseUp);
    };
  }, [dragging]);

  const applyScale = (nextScale: number) => {
    const clamped = clampScale(nextScale);
    setFitMode(false);
    setScale(clamped);
    if (clamped < 1) {
      setOffset({ x: 0, y: 0 });
    }
  };

  const handleZoomIn = () => {
    applyScale((fitMode ? 1 : scale) + BUTTON_ZOOM_STEP);
  };

  const handleZoomOut = () => {
    applyScale((fitMode ? 1 : scale) - BUTTON_ZOOM_STEP);
  };

  const handleActualSize = () => {
    setFitMode(false);
    setScale(1);
    setOffset({ x: 0, y: 0 });
  };

  const handleFitToWindow = () => {
    setFitMode(true);
    setScale(1);
    setOffset({ x: 0, y: 0 });
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (event.deltaY === 0) return;
    event.preventDefault();
    const baseScale = fitMode ? 1 : scale;
    const direction = event.deltaY < 0 ? 1 : -1;
    const next = baseScale * (1 + direction * WHEEL_ZOOM_FACTOR);
    applyScale(next);
  };

  const canPan = !fitMode && scale >= 1;

  const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!canPan || event.button !== 0) return;
    event.preventDefault();
    dragOriginRef.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      startX: offset.x,
      startY: offset.y,
    };
    setDragging(true);
  };

  const handleDoubleClick = () => {
    if (fitMode) {
      handleActualSize();
    } else {
      handleFitToWindow();
    }
  };

  const handleImageLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const img = event.currentTarget;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
    }
  };

  const displayPercent = Math.round(scale * 100);

  return (
    <div
      data-testid="file-viewer-image-panzoom"
      className="flex h-full min-h-0 w-full flex-col bg-[var(--surface-card)] text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--surface-divider)] bg-[var(--surface-sidebar)] px-3.5 py-2 text-xs">
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="image-panzoom-zoom-out"
            aria-label="缩小"
            title="缩小"
            disabled={!fitMode && scale <= MIN_SCALE}
            onClick={handleZoomOut}
            className="inline-flex h-7 w-7 items-center justify-center rounded border border-[var(--surface-hairline)] bg-[var(--surface-card)] text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>

          <span
            data-testid="image-panzoom-percent"
            className="min-w-[50px] text-center font-mono text-xs tabular-nums text-muted-foreground"
          >
            {displayPercent}%
          </span>

          <button
            type="button"
            data-testid="image-panzoom-zoom-in"
            aria-label="放大"
            title="放大"
            disabled={!fitMode && scale >= MAX_SCALE}
            onClick={handleZoomIn}
            className="inline-flex h-7 w-7 items-center justify-center rounded border border-[var(--surface-hairline)] bg-[var(--surface-card)] text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            data-testid="image-panzoom-actual"
            onClick={handleActualSize}
            className={`ml-1 inline-flex h-7 items-center rounded border px-2 font-mono text-[11px] font-medium transition-colors ${
              !fitMode && scale === 1
                ? 'border-[var(--gba-brand)] bg-[var(--surface-active)] text-[var(--gba-blue)]'
                : 'border-[var(--surface-hairline)] bg-[var(--surface-card)] text-foreground hover:bg-[var(--surface-hover)]'
            }`}
          >
            1:1
          </button>

          <button
            type="button"
            data-testid="image-panzoom-fit"
            onClick={handleFitToWindow}
            className={`inline-flex h-7 items-center gap-1 rounded border px-2 text-[11px] font-medium transition-colors ${
              fitMode
                ? 'border-[var(--gba-brand)] bg-[var(--surface-active)] text-[var(--gba-blue)]'
                : 'border-[var(--surface-hairline)] bg-[var(--surface-card)] text-foreground hover:bg-[var(--surface-hover)]'
            }`}
          >
            <RotateCcw className="h-3 w-3" />
            <span>适应窗口</span>
          </button>
        </div>

        <div className="flex items-center gap-2.5 text-muted-foreground">
          {naturalSize && (
            <span
              data-testid="image-panzoom-dimensions"
              className="font-mono text-[11px] tabular-nums"
            >
              {naturalSize.width} × {naturalSize.height}
            </span>
          )}
          {onOpenLightbox && (
            <button
              type="button"
              data-testid="image-panzoom-fullscreen"
              aria-label={`全屏预览 ${alt}`}
              title="全屏预览"
              onClick={onOpenLightbox}
              className="inline-flex h-7 items-center gap-1 rounded border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
            >
              {fitMode ? <Maximize2 className="h-3 w-3" /> : <Maximize className="h-3 w-3" />}
              <span>全屏</span>
            </button>
          )}
        </div>
      </div>

      <div
        data-testid="image-panzoom-stage"
        onWheel={handleWheel}
        onMouseDown={handleMouseDown}
        onDoubleClick={handleDoubleClick}
        className={`friday-image-checkerboard relative flex min-h-0 flex-1 select-none items-center justify-center overflow-hidden p-4 ${
          canPan ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-default'
        }`}
      >
        <img
          src={src}
          alt={alt}
          draggable={false}
          onLoad={handleImageLoad}
          onError={() => onImageError?.()}
          data-testid="image-panzoom-img"
          data-fit-mode={fitMode ? 'true' : 'false'}
          className={
            fitMode
              ? 'max-h-full max-w-full object-contain shadow-sm'
              : 'max-w-none select-none shadow-sm'
          }
          style={
            fitMode
              ? undefined
              : {
                  transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
                  transformOrigin: 'center center',
                }
          }
        />
      </div>
    </div>
  );
}

/**
 * Interactive image viewer with checkerboard transparency backdrop, wheel/button zoom
 * (25%–500%), 1:1 actual size, fit-to-window, drag-to-pan when zoomed, natural dimension
 * readout, and optional fullscreen lightbox trigger.
 */
export function ImagePanZoomBody(props: ImagePanZoomBodyProps): JSX.Element {
  return <ImagePanZoomCanvas key={props.src} {...props} />;
}

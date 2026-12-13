import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MouseEvent as ReactMouseEvent,
  TouchEvent as ReactTouchEvent,
  WheelEvent as ReactWheelEvent,
} from 'react';
import { ChevronLeft, ChevronRight, Download, Minus, RotateCw } from 'lucide-react';

import { PixelCloseIcon, PixelPlusIcon } from '@/shared/ui/PixelIcons';

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 6;
const ZOOM_STEP = 0.25;
const SWIPE_THRESHOLD_PX = 52;
const LIGHTBOX_FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 1000) / 1000));
}

export type LightboxImageItem = {
  src: string;
  filename: string;
  alt?: string;
};

export type ImageLightboxModalProps = {
  /** Single-image fallback URL (still supported for legacy callers). */
  src?: string;
  /** Single-image fallback filename. */
  filename?: string;
  /** Optional ordered image gallery for prev/next browsing within a channel or directory. */
  items?: readonly LightboxImageItem[];
  /** Starting index inside `items` (clamped automatically). */
  initialIndex?: number;
  /** Optional callback fired whenever the active gallery index changes. */
  onIndexChange?: (index: number) => void;
  onClose: () => void;
  testId?: string;
};

/**
 * Unified FRIDAY fullscreen image lightbox (replaces both chat and code-editor image viewers):
 * - Multi-image prev/next gallery (`items[] + initialIndex`) with `←/→` keys, pixel-cut arrows, touch swipe, and `N / M` Silkscreen counter.
 * - Pointer-centered smooth continuous zoom (`25%–600%`) via wheel & trackpad/mobile pinch-to-zoom.
 * - Double-click / double-tap `fit ↔ 2x` around cursor, drag-to-pan when zoomed, `0` reset, `r` rotate 90°, `Esc` / backdrop close.
 */
export function ImageLightboxModal({
  src = '',
  filename = 'image.png',
  items,
  initialIndex = 0,
  onIndexChange,
  onClose,
  testId = 'group-chat-image-lightbox',
}: ImageLightboxModalProps) {
  const gallery = useMemo<LightboxImageItem[]>(() => {
    if (Array.isArray(items) && items.length > 0) {
      return items.map((item) => ({
        src: item.src,
        filename: item.filename || 'image.png',
        alt: item.alt,
      }));
    }
    if (src) {
      return [{ src, filename: filename || 'image.png' }];
    }
    return [];
  }, [filename, items, src]);

  const clampedInitialIndex = useMemo(() => {
    if (gallery.length === 0) return 0;
    return Math.max(0, Math.min(gallery.length - 1, Math.trunc(initialIndex)));
  }, [gallery.length, initialIndex]);

  const [currentIndex, setCurrentIndex] = useState(clampedInitialIndex);
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [isActualSize, setIsActualSize] = useState(false);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [isInteracting, setIsInteracting] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const scaleRef = useRef(scale);
  const offsetRef = useRef(offset);
  const dragStartRef = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);
  const pinchStartRef = useRef<{
    distance: number;
    scale: number;
    originX: number;
    originY: number;
    midX: number;
    midY: number;
  } | null>(null);
  const touchSwipeRef = useRef<{ x: number; y: number; originX: number; originY: number; active: boolean } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const didDragRef = useRef(false);

  useEffect(() => {
    scaleRef.current = scale;
  }, [scale]);

  useEffect(() => {
    offsetRef.current = offset;
  }, [offset]);

  useEffect(() => {
    setCurrentIndex(clampedInitialIndex);
  }, [clampedInitialIndex]);

  const safeIndex = gallery.length > 0 ? Math.max(0, Math.min(gallery.length - 1, currentIndex)) : 0;
  const activeItem = gallery[safeIndex] ?? { src, filename: filename || 'image.png' };
  const hasMultiple = gallery.length > 1;

  const resetTransform = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setRotation(0);
    setIsActualSize(false);
  }, []);

  const navigateTo = useCallback(
    (nextIndex: number) => {
      if (gallery.length <= 1) return;
      const wrapped = ((nextIndex % gallery.length) + gallery.length) % gallery.length;
      setCurrentIndex(wrapped);
      resetTransform();
      onIndexChange?.(wrapped);
    },
    [gallery.length, onIndexChange, resetTransform],
  );

  const handlePrev = useCallback(() => {
    navigateTo(safeIndex - 1);
  }, [navigateTo, safeIndex]);

  const handleNext = useCallback(() => {
    navigateTo(safeIndex + 1);
  }, [navigateTo, safeIndex]);

  /** Zooms smoothly around a viewport point `(clientX, clientY)` so the pixel under the cursor stays anchored. */
  const zoomAroundPoint = useCallback((targetScaleRaw: number, clientX?: number, clientY?: number) => {
    const prevScale = scaleRef.current;
    const nextScale = clampZoom(targetScaleRaw);
    setIsActualSize(false);

    if (nextScale <= 1) {
      setScale(nextScale);
      setOffset({ x: 0, y: 0 });
      return;
    }

    if (typeof clientX === 'number' && typeof clientY === 'number' && stageRef.current && prevScale > 0) {
      const rect = stageRef.current.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const pointerX = clientX - centerX;
      const pointerY = clientY - centerY;
      const ratio = nextScale / prevScale;
      const prevOffset = offsetRef.current;
      setOffset({
        x: pointerX - (pointerX - prevOffset.x) * ratio,
        y: pointerY - (pointerY - prevOffset.y) * ratio,
      });
    }
    setScale(nextScale);
  }, []);

  const handleReset = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setIsActualSize(false);
  }, []);

  const handleZoomIn = useCallback(() => {
    zoomAroundPoint(scaleRef.current + ZOOM_STEP);
  }, [zoomAroundPoint]);

  const handleZoomOut = useCallback(() => {
    zoomAroundPoint(scaleRef.current - ZOOM_STEP);
  }, [zoomAroundPoint]);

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
      let targetScale = 2;
      if (img && img.naturalWidth > 0 && img.naturalHeight > 0 && img.clientWidth > 0 && img.clientHeight > 0) {
        targetScale = clampZoom(Math.max(img.naturalWidth / img.clientWidth, img.naturalHeight / img.clientHeight));
      }
      setScale(targetScale);
      setOffset({ x: 0, y: 0 });
      return true;
    });
  }, []);

  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLImageElement>) => {
      event.stopPropagation();
      if (scaleRef.current > 1.05) {
        handleReset();
      } else {
        zoomAroundPoint(2, event.clientX, event.clientY);
      }
    },
    [handleReset, zoomAroundPoint],
  );

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      // Support both trackpad pinch (ctrlKey + smooth deltaY) and stepped mouse wheel smoothly.
      const intensity = event.ctrlKey ? 0.01 : 0.0022;
      const clampedDelta = Math.max(-180, Math.min(180, event.deltaY));
      const factor = Math.exp(-clampedDelta * intensity);
      zoomAroundPoint(scaleRef.current * factor, event.clientX, event.clientY);
    },
    [zoomAroundPoint],
  );

  const handleMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLImageElement>) => {
      if (event.button !== 0 || scaleRef.current <= 1) return;
      event.preventDefault();
      event.stopPropagation();
      didDragRef.current = false;
      dragStartRef.current = {
        x: event.clientX,
        y: event.clientY,
        originX: offsetRef.current.x,
        originY: offsetRef.current.y,
      };
      setIsInteracting(true);
    },
    [],
  );

  useEffect(() => {
    if (!isInteracting) return undefined;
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
      setIsInteracting(false);
      dragStartRef.current = null;
    };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isInteracting]);

  const handleTouchStart = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    if (event.touches.length === 2) {
      const [t0, t1] = [event.touches[0], event.touches[1]];
      const distance = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      pinchStartRef.current = {
        distance: Math.max(1, distance),
        scale: scaleRef.current,
        originX: offsetRef.current.x,
        originY: offsetRef.current.y,
        midX: (t0.clientX + t1.clientX) / 2,
        midY: (t0.clientY + t1.clientY) / 2,
      };
      touchSwipeRef.current = null;
      setIsInteracting(true);
      return;
    }

    if (event.touches.length === 1) {
      const touch = event.touches[0];
      const now = Date.now();
      const prevTap = lastTapRef.current;
      if (prevTap && now - prevTap.time < 280 && Math.hypot(touch.clientX - prevTap.x, touch.clientY - prevTap.y) < 36) {
        lastTapRef.current = null;
        if (scaleRef.current > 1.05) {
          handleReset();
        } else {
          zoomAroundPoint(2, touch.clientX, touch.clientY);
        }
        return;
      }
      lastTapRef.current = { time: now, x: touch.clientX, y: touch.clientY };
      touchSwipeRef.current = {
        x: touch.clientX,
        y: touch.clientY,
        originX: offsetRef.current.x,
        originY: offsetRef.current.y,
        active: true,
      };
      if (scaleRef.current > 1) {
        setIsInteracting(true);
      }
    }
  }, [handleReset, zoomAroundPoint]);

  const handleTouchMove = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    if (event.touches.length === 2 && pinchStartRef.current) {
      const [t0, t1] = [event.touches[0], event.touches[1]];
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      const start = pinchStartRef.current;
      const nextScale = clampZoom(start.scale * (dist / start.distance));
      setIsActualSize(false);
      if (nextScale <= 1) {
        setScale(nextScale);
        setOffset({ x: 0, y: 0 });
      } else if (stageRef.current) {
        const rect = stageRef.current.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const ratio = nextScale / start.scale;
        const startRelX = start.midX - centerX;
        const startRelY = start.midY - centerY;
        const panDx = midX - start.midX;
        const panDy = midY - start.midY;
        setScale(nextScale);
        setOffset({
          x: startRelX - (startRelX - start.originX) * ratio + panDx,
          y: startRelY - (startRelY - start.originY) * ratio + panDy,
        });
      }
      didDragRef.current = true;
      return;
    }

    if (event.touches.length === 1 && touchSwipeRef.current?.active && scaleRef.current > 1) {
      const touch = event.touches[0];
      const dx = touch.clientX - touchSwipeRef.current.x;
      const dy = touch.clientY - touchSwipeRef.current.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        didDragRef.current = true;
      }
      setOffset({
        x: touchSwipeRef.current.originX + dx,
        y: touchSwipeRef.current.originY + dy,
      });
    }
  }, []);

  const handleTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      if (pinchStartRef.current && event.touches.length < 2) {
        pinchStartRef.current = null;
        setIsInteracting(false);
      }

      if (touchSwipeRef.current?.active && event.touches.length === 0) {
        const swipe = touchSwipeRef.current;
        touchSwipeRef.current = null;
        setIsInteracting(false);
        const changed = event.changedTouches[0];
        if (changed && scaleRef.current <= 1.05 && hasMultiple) {
          const dx = changed.clientX - swipe.x;
          const dy = changed.clientY - swipe.y;
          if (Math.abs(dx) >= SWIPE_THRESHOLD_PX && Math.abs(dx) > Math.abs(dy) * 1.2) {
            if (dx < 0) handleNext();
            else handlePrev();
          }
        }
      }
    },
    [handleNext, handlePrev, hasMultiple],
  );

  // Capture focus immediately on mount (moving focus away from xterm-helper-textarea or any
  // underlying editor), keep stray focus inside the lightbox while open, and restore focus on close.
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    previousFocusRef.current = prev;

    const claimFocus = () => {
      const stage = stageRef.current;
      if (!stage) return;
      if (stage.contains(document.activeElement)) return;
      stage.focus({ preventScroll: true });
    };

    claimFocus();
    const rafId = window.requestAnimationFrame(claimFocus);

    const handleFocusIn = (event: FocusEvent) => {
      const stage = stageRef.current;
      if (!stage) return;
      const target = event.target as Node | null;
      if (target && !stage.contains(target)) {
        event.stopPropagation();
        stage.focus({ preventScroll: true });
      }
    };

    document.addEventListener('focusin', handleFocusIn, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('focusin', handleFocusIn, true);
      const restoreTarget = previousFocusRef.current;
      previousFocusRef.current = null;
      if (restoreTarget && restoreTarget.isConnected) {
        try {
          restoreTarget.focus({ preventScroll: true });
        } catch {
          restoreTarget.focus();
        }
      }
    };
  }, []);

  // Capture-phase keyboard, focus-trap (Tab/Shift+Tab), and paste isolation so NO input
  // can ever leak through to xterm.js (`xterm-helper-textarea`) or underlying editors.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const stage = stageRef.current;
      const activeInLightbox = Boolean(stage && document.activeElement && stage.contains(document.activeElement));

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onClose();
        return;
      }

      if (event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (!stage) return;
        const focusables = Array.from(stage.querySelectorAll<HTMLElement>(LIGHTBOX_FOCUSABLE_SELECTOR));
        if (focusables.length === 0) {
          stage.focus({ preventScroll: true });
          return;
        }
        const currentIdx = focusables.indexOf(document.activeElement as HTMLElement);
        const nextIdx = event.shiftKey
          ? (currentIdx <= 0 ? focusables.length - 1 : currentIdx - 1)
          : (currentIdx === -1 || currentIdx >= focusables.length - 1 ? 0 : currentIdx + 1);
        focusables[nextIdx]?.focus({ preventScroll: true });
        return;
      }

      // Block paste shortcuts (Cmd+V / Ctrl+V) from reaching underlying terminals/editors.
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }

      if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          if (hasMultiple) handlePrev();
          return;
        }
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          if (hasMultiple) handleNext();
          return;
        }
        if (event.key === '+' || event.key === '=') {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          handleZoomIn();
          return;
        }
        if (event.key === '-' || event.key === '_') {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          handleZoomOut();
          return;
        }
        if (event.key === '0') {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          handleReset();
          return;
        }
        if (event.key === 'r' || event.key === 'R') {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          handleRotate();
          return;
        }
        // Allow Enter/Space activation ONLY when a lightbox control itself holds focus.
        if (
          (event.key === 'Enter' || event.key === ' ')
          && activeInLightbox
          && document.activeElement !== stage
          && (document.activeElement?.tagName === 'BUTTON' || document.activeElement?.tagName === 'A')
        ) {
          return;
        }
        // Swallow all other plain keys so nothing leaks into xterm or background shortcuts.
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }

      // Swallow Ctrl+<key> terminal control signals (e.g. Ctrl+C/D/Z) and any key targeting outside lightbox.
      if (event.ctrlKey || !activeInLightbox) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
    };

    const handlePaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    const handleStrayInput = (event: Event) => {
      const stage = stageRef.current;
      const target = event.target as Node | null;
      if (!stage || !target || !stage.contains(target)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('paste', handlePaste, true);
    window.addEventListener('beforeinput', handleStrayInput, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('paste', handlePaste, true);
      window.removeEventListener('beforeinput', handleStrayInput, true);
    };
  }, [handleNext, handlePrev, handleReset, handleRotate, handleZoomIn, handleZoomOut, hasMultiple, onClose]);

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
      ref={stageRef}
      tabIndex={-1}
      data-escape-layer
      data-testid={testId}
      role="dialog"
      aria-modal="true"
      aria-label={`图片预览 ${activeItem.filename}`}
      onClick={handleBackdropClick}
      onWheel={handleWheel}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      className="fixed inset-0 z-[10000] flex touch-none items-center justify-center overflow-hidden bg-[var(--surface-scrim-media)] p-6 backdrop-blur-sm select-none outline-none"
    >
      {/* Top-right pixel-cut close button */}
      <button
        type="button"
        aria-label="关闭图片预览"
        title="关闭 (Esc)"
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        className="fixed right-4 top-4 z-20 flex h-8 w-8 items-center justify-center border border-[var(--surface-hairline)] bg-[var(--surface-card)] text-foreground shadow-lg transition-colors hover:bg-[var(--surface-hover)] active:translate-y-px dark:bg-[var(--surface-sidebar)]"
        style={{ clipPath: 'var(--gba-cut-sm)' }}
      >
        <PixelCloseIcon className="h-3.5 w-3.5" />
      </button>

      {/* Prev / Next gallery navigation buttons */}
      {hasMultiple && (
        <>
          <button
            type="button"
            data-testid="image-lightbox-prev"
            aria-label="上一张"
            title="上一张 (←)"
            onClick={(event) => {
              event.stopPropagation();
              handlePrev();
            }}
            className="fixed left-3 top-1/2 z-20 flex h-10 w-9 -translate-y-1/2 items-center justify-center border border-[var(--surface-hairline)] bg-[var(--surface-card)] text-foreground shadow-lg transition-colors hover:bg-[var(--gba-cta)] hover:text-primary active:translate-y-[calc(-50%+1px)] dark:bg-[var(--surface-sidebar)] sm:left-5"
            style={{ clipPath: 'var(--gba-cut-sm)' }}
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <button
            type="button"
            data-testid="image-lightbox-next"
            aria-label="下一张"
            title="下一张 (→)"
            onClick={(event) => {
              event.stopPropagation();
              handleNext();
            }}
            className="fixed right-3 top-1/2 z-20 flex h-10 w-9 -translate-y-1/2 items-center justify-center border border-[var(--surface-hairline)] bg-[var(--surface-card)] text-foreground shadow-lg transition-colors hover:bg-[var(--gba-cta)] hover:text-primary active:translate-y-[calc(-50%+1px)] dark:bg-[var(--surface-sidebar)] sm:right-5"
            style={{ clipPath: 'var(--gba-cut-sm)' }}
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        </>
      )}

      {/* Image stage */}
      <div
        onClick={(event) => event.stopPropagation()}
        className="relative flex max-h-[86vh] max-w-[90vw] items-center justify-center"
      >
        <img
          ref={imgRef}
          src={activeItem.src}
          alt={activeItem.alt || activeItem.filename}
          draggable={false}
          data-testid="image-lightbox-img"
          data-zoom-scale={String(scale)}
          data-rotation={String(rotation)}
          data-gallery-index={String(safeIndex)}
          onMouseDown={handleMouseDown}
          onDoubleClick={handleDoubleClick}
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale}) rotate(${rotation}deg)`,
          }}
          className={`max-h-[82vh] max-w-[88vw] border border-white/15 object-contain shadow-2xl ${
            isInteracting ? 'cursor-grabbing' : scale > 1 ? 'cursor-grab' : 'cursor-zoom-in'
          }`}
        />
      </div>

      {/* Bottom GBA pixel-cut floating toolbar */}
      <div
        data-testid="image-lightbox-toolbar"
        onClick={(event) => event.stopPropagation()}
        className="fixed bottom-5 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-2.5 py-1.5 text-foreground shadow-xl dark:bg-[var(--surface-sidebar)]"
        style={{ clipPath: 'var(--gba-cut)' }}
      >
        {hasMultiple && (
          <>
            <span
              data-testid="image-lightbox-counter"
              className="font-pixel px-1.5 text-[11px] tabular-nums text-[var(--gba-gold-text)]"
            >
              {safeIndex + 1} / {gallery.length}
            </span>
            <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-[var(--surface-hairline)]" />
          </>
        )}

        <button
          type="button"
          aria-label="缩小"
          title="缩小 (-)"
          disabled={scale <= MIN_ZOOM}
          onClick={handleZoomOut}
          className="flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          data-testid="image-lightbox-zoom-level"
          aria-label="重置缩放"
          title="重置适应窗口 (0)"
          onClick={handleReset}
          className="font-pixel flex h-7 min-w-[48px] items-center justify-center px-1.5 text-[10px] tabular-nums text-foreground transition-colors hover:bg-[var(--surface-hover)]"
        >
          {zoomPercent}%
        </button>

        <button
          type="button"
          aria-label="放大"
          title="放大 (+)"
          disabled={scale >= MAX_ZOOM}
          onClick={handleZoomIn}
          className="flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
        >
          <PixelPlusIcon className="h-3.5 w-3.5" />
        </button>

        <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-[var(--surface-hairline)]" />

        <button
          type="button"
          data-testid="image-lightbox-actual-toggle"
          aria-label={isActualSize ? '适应窗口' : '1:1 原图'}
          title={isActualSize ? '适应窗口' : '1:1 原图'}
          aria-pressed={isActualSize}
          onClick={handleToggleActualSize}
          className={`font-pixel flex h-7 items-center justify-center px-1.5 text-[10px] transition-colors ${
            isActualSize
              ? 'bg-[var(--gba-cta)] text-primary'
              : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
          }`}
        >
          {isActualSize ? 'FIT' : '1:1'}
        </button>

        <button
          type="button"
          aria-label="顺时针旋转 90°"
          title="旋转 90° (R)"
          onClick={handleRotate}
          className="flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
        >
          <RotateCw className="h-3.5 w-3.5" />
        </button>

        <a
          href={activeItem.src}
          download={activeItem.filename || 'image.png'}
          aria-label="下载原图"
          title="下载原图"
          className="flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
        >
          <Download className="h-3.5 w-3.5" />
        </a>
      </div>
    </div>
  );
}

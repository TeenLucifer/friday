import { memo, useEffect, useRef } from 'react';

import {
  computeLakesidePixelScale,
  LAKESIDE_DARK_PALETTE,
  LAKESIDE_LIGHT_PALETTE,
  type LakesidePalette,
} from '@/modules/project-workspace/home/lakesidePalette';

const BASE_W = 466;
const BASE_H = 300;
const BASE_HORIZON_Y = 161;
const AMBIENT_STEP_INTERVAL_MS = 1_200;

type DrawRectFn = (x: number, y: number, w: number, h: number, color: string) => void;

function createSeededRandom(initialSeed: number): () => number {
  let seed = initialSeed >>> 0;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

/** Paints softened 4-step grass-to-canvas transition strips below the grass edge in light mode. */
function paintSoftBank(
  x: number,
  y: number,
  tints: readonly string[],
  draw: DrawRectFn,
): void {
  if (tints.length === 0) return;
  const jitter = Math.sin(x * 3.42) * 1.1 + Math.sin(x * 0.09) * 0.7;
  const heights = [5, 9, 13, 17];
  for (let j = Math.min(tints.length, heights.length) - 1; j >= 0; j -= 1) {
    draw(x, y, 1, Math.max(1, Math.round(heights[j]! + jitter)), tints[j]!);
  }
}

/** Draws the canonical 466x300 deterministic lakeside base scene onto `ctx` at `(0, 0)`. */
function drawBaseLakesideScene(
  ctx: CanvasRenderingContext2D,
  palette: LakesidePalette,
  baseFill: string,
): void {
  const rand = createSeededRandom(78229);
  const rect: DrawRectFn = (x, y, w, h, color) => {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), Math.ceil(w), Math.ceil(h));
  };
  const disk = (x: number, y: number, r: number, color: string) => {
    for (let i = -r; i <= r; i += 1) {
      const w = Math.round(Math.sqrt(r * r - i * i));
      rect(x - w, y + i, 2 * w + 1, 1, color);
    }
  };
  const star = (x: number, y: number, color: string) => {
    rect(x - 1, y, 3, 1, color);
    rect(x, y - 2, 1, 5, color);
  };

  // 1. Stepped pixel sky bands
  const bandStarts = [0, 38, 58, 76, 90, 102, 113, 122, 131];
  for (let i = 0; i < palette.sky.length; i += 1) {
    const y = bandStarts[i]!;
    rect(0, y, BASE_W, BASE_H - y, palette.sky[i]!);
    if (i > 0) {
      for (let j = 0; j < 47; j += 1) {
        rect(rand() * BASE_W, y - 1 - rand() * 2, rand() * 9, 1, palette.sky[i]!);
      }
    }
  }

  // 2. Night starfield (avoiding logo box center)
  if (palette.isDark) {
    for (let i = 0; i < 138; i += 1) {
      const x = rand() * BASE_W;
      const y = rand() * 120;
      if (x > 157 && x < 309 && y > 37 && y < 110) continue;
      rect(x, y, 1, 1, palette.starDust[i % 3]!);
      if (i % 18 === 0) star(x, y, palette.starCross);
    }
  }

  // 3. Sun (light) or crescent moon + 4 warm gold stars (dark)
  const sunX = 364;
  const sunY = 87;
  if (!palette.isDark) {
    disk(sunX, sunY, 16, palette.celestial);
  } else {
    for (let x = 348; x <= 380; x += 1) {
      for (let y = 71; y <= 103; y += 1) {
        if ((x - 364) ** 2 + (y - 87) ** 2 <= 256 && (x - 358) ** 2 + (y - 82) ** 2 > 225) {
          rect(x, y, 1, 1, palette.celestial);
        }
      }
    }
    const goldCoords: Array<[number, number]> = [
      [99, 67],
      [390, 104],
      [288, 30],
      [155, 103],
    ];
    for (const [gx, gy] of goldCoords) {
      star(gx, gy, palette.starGold);
    }
  }

  // 4. Stepped pixel clouds
  const cloud = (x: number, y: number, k: number) => {
    for (let i = 0; i < 18; i += 1) {
      const t = rand();
      rect(x + k * t, y - 2, rand() * 13, 2, palette.cloudShade);
      rect(
        x + k * t,
        y - 3 - Math.floor(4 * Math.sin(t * Math.PI)),
        rand() * 11,
        2 + Math.floor(4 * Math.sin(t * Math.PI)),
        palette.cloudTop,
      );
    }
    rect(x - 6, y, Math.round(k * 0.66), 1, palette.cloudShade);
    rect(x + k * 0.45, y + 2, k * 0.55, 1, palette.cloudShade);
  };
  cloud(33, 93, 44);
  cloud(347, 103, 43);
  cloud(391, 73, 23);
  cloud(103, 115, 27);
  cloud(300, 121, 28);

  // 5. Mountain ranges
  const peaks = (
    pts: Array<[number, number]>,
    col: string,
    lit: string,
    ice?: string,
  ) => {
    let b = 1;
    let jitter = 0;
    for (let x = 0; x < BASE_W; x += 1) {
      if (b < pts.length - 1 && x > pts[b]![0]) b += 1;
      const [x1, y1] = pts[b - 1]!;
      const [x2, y2] = pts[b]!;
      const slope = (y2 - y1) / Math.max(1, x2 - x1);
      jitter = jitter * 0.6 + (rand() - 0.5) * 2.1;
      const y = Math.floor(y1 + (x - x1) * slope + jitter);
      rect(x, y, 1, 152 - y, col);
      if (slope < 0 && lit) rect(x, y, 1, 2 + rand() * 3, lit);
      if (ice && y < 115) {
        rect(x, y, 1, Math.max(1, (115 - y) * (0.4 + rand() * 0.7)), slope < 0 ? ice : lit);
      }
    }
  };
  peaks(
    [
      [0, 122], [34, 115], [42, 117], [68, 99], [75, 105], [81, 101], [110, 123],
      [127, 117], [145, 124], [194, 134], [263, 134], [302, 119], [318, 125],
      [337, 113], [348, 119], [372, 108], [401, 122], [426, 107], [466, 121],
    ],
    palette.farPeak,
    palette.farPeakLit,
    palette.farPeakSnow,
  );
  peaks(
    [
      [0, 112], [20, 114], [49, 128], [74, 122], [107, 139], [162, 144],
      [240, 149], [281, 140], [320, 132], [348, 138], [414, 117], [466, 111],
    ],
    palette.nearPeak,
    palette.nearPeakLit,
  );

  // 6. Lake water + shimmer + reflection column
  for (let y = 142; y <= 176; y += 1) {
    rect(0, y, BASE_W, 1, palette.water[Math.min(4, Math.floor((y - 142) / 7))]!);
    for (let i = 0; i < 16; i += 1) {
      rect(rand() * BASE_W, y, 1 + rand() * 8, 1, palette.waterShimmer);
    }
    if (y % 2 === 1) {
      rect(351 + rand() * 14, y, 5 + rand() * 9, 1, palette.waterReflect);
    }
  }

  // 7. Pine trees & shoreline silhouettes
  const tree = (x: number, y: number, h: number, col: string, lit?: string) => {
    rect(x - 1, y - h, 2, h, col);
    for (let i = 2; i < h - 1; i += 1) {
      const w = Math.floor((i * 0.24 + 1) * (0.7 + (i % 5) * 0.1));
      rect(x - w, y - h + i, 2 * w + 1, 1, col);
      if (lit && i % 4 === 0) rect(x + w - 1, y - h + i, 2, 1, lit);
    }
  };
  const shore = (x0: number, x1: number, y: number, h: number, col: string, step: number) => {
    for (let x = x0; x < x1; x += 1) {
      const n = (x - x0) / (x1 - x0);
      const hh = Math.round(h * Math.sin(n * Math.PI) * (1 + 0.17 * Math.sin(n * 14) + 0.1 * rand()));
      rect(x, y - hh, 1, hh + 1, col);
      if (x % step === 0) tree(x, y - hh + 1, Math.floor(3 + rand() * hh * 0.75), col);
      if (rand() < 0.3) rect(x, y + 1 + rand() * 3, 3, 1, col);
    }
  };
  shore(-110, 147, 154, 23, palette.shoreFarLeft, 3);
  shore(375, 545, 151, 20, palette.shoreFarRight, 3);

  // 8. Lighthouse & keeper cottage (left of center, anchored at x=66..93)
  rect(69, 114, 7, 23, palette.ink);
  rect(66, 112, 13, 2, palette.ink);
  rect(68, 106, 9, 6, palette.ink);
  rect(70, 107, 5, 4, palette.glow);
  for (let i = 0; i < 5; i += 1) rect(66 + i, 105 - i, 13 - i * 2, 1, palette.roof);
  rect(72, 98, 1, 4, palette.ink);
  rect(74, 115, 2, 16, palette.roof);
  rect(69, 120, 7, 3, palette.roof);
  rect(79, 128, 12, 8, palette.ink);
  for (let i = 0; i < 6; i += 1) rect(76 + i, 127 - i, 18 - i * 2, 1, palette.roof);
  for (let i = 0; i < 2; i += 1) rect(81 + i * 5, 129, 2, 3, palette.glow);

  // 9. Foreground dark shoreline
  shore(-35, 107, 159, 17, palette.ink, 5);
  shore(401, 511, 161, 19, palette.ink, 5);

  // 10. Foreground grass bank smoothly meeting `--surface-chat`
  for (let x = 0; x < BASE_W; x += 1) {
    const y = Math.round(BASE_HORIZON_Y + Math.sin(x * 0.04) * 1.2 - Math.pow(Math.abs(x - 233) / 233, 5) * 9);
    rect(x, y, 1, BASE_H - y, baseFill);
    paintSoftBank(x, y, palette.bankTints, rect);
    rect(x, y, 1, 1 + rand() * 4, palette.edge);
    if (rand() < 0.6) rect(x, y - 1, 1, 2, palette.green);
    if (rand() < 0.12) {
      rect(x, y + 6 + rand() * 3, rand() * 3, 1, palette.isDark ? palette.edge : palette.green);
    }
    if (rand() < 0.15) rect(x, y - 1 - rand() * 2, 1, 2, palette.edge);
  }

  for (const x of [1, 8, 18, 23, 35, 429, 439, 447, 458, 464]) {
    tree(x, 162, 16 + Math.floor(rand() * 27), palette.sideTreeInk, palette.edge);
  }
  for (let i = 0; i < 42; i += 1) {
    const x = rand() * BASE_W;
    if (x > 118 && x < 349) continue;
    rect(x, 161 + rand() * 7, 1, 1, i % 2 ? palette.glow : palette.green);
  }
}

/** Draws subtle 2-frame ambient twinkle (stars, lake glints, lighthouse pulse) without touching static terrain. */
function drawAmbientOverlay(
  ctx: CanvasRenderingContext2D,
  palette: LakesidePalette,
  shift: number,
  head: number,
  frame: number,
): void {
  const phase = frame % 2;
  if (palette.isDark) {
    const twinkleStars: Array<[number, number]> = [
      [99, 67],
      [390, 104],
      [288, 30],
      [155, 103],
    ];
    twinkleStars.forEach(([sx, sy], idx) => {
      if ((idx + phase) % 2 === 0) {
        ctx.fillStyle = '#fff8dc';
        ctx.fillRect(shift + sx, head + sy, 1, 1);
      }
    });
    // Gentle lighthouse lantern warmth pulse
    ctx.fillStyle = phase === 0 ? '#ffe4a8' : palette.glow;
    ctx.fillRect(shift + 71, head + 108, 3, 2);
  } else {
    // Gentle sunlit water glints
    const glints: Array<[number, number, number]> = [
      [212, 149, 4],
      [284, 153, 5],
      [356, 151, 6],
      [182, 155, 3],
    ];
    glints.forEach(([gx, gy, gw], idx) => {
      if ((idx + phase) % 2 === 0) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(shift + gx, head + gy, gw, 1);
      }
    });
  }
}

export type LakesideCanvasProps = {
  isDarkMode: boolean;
  reducedMotion: boolean;
  /** Container ref used to observe net width/height for integer 3x/2x/1x scaling and ultrawide extension. */
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** Vertical pixel offset (from container top) where the crew's feet stand on the grass horizon. */
  horizonAnchorY?: number;
};

/**
 * Procedural deterministic pixel-art lakeside backdrop (`3x / 2x / 1x` integer scaling by net width,
 * seamless ultrawide side/top extension, softened light-mode grass bank meeting `--surface-chat`,
 * and low-CPU stepped twinkle respecting `reduced-motion`).
 */
export const LakesideCanvas = memo(function LakesideCanvas({
  isDarkMode,
  reducedMotion,
  containerRef,
  horizonAnchorY,
}: LakesideCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const staticSnapshotRef = useRef<{
    canvas: HTMLCanvasElement;
    shift: number;
    head: number;
    palette: LakesidePalette;
  } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      const isJsdomUnmocked =
        typeof navigator !== 'undefined'
        && /jsdom/i.test(navigator.userAgent)
        && !('mock' in canvas.getContext);
      if (!isJsdomUnmocked) {
        ctx = canvas.getContext('2d');
      }
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const palette = isDarkMode ? LAKESIDE_DARK_PALETTE : LAKESIDE_LIGHT_PALETTE;
    // Use the palette's canonical `--surface-chat` base directly so in-place dark<->light toggles
    // never race ahead of parent ThemeContext toggling `html.dark`.
    const baseFill = palette.fallbackBase;

    // Pre-render the 466x300 canonical base scene once per theme change.
    const offscreenBase = document.createElement('canvas');
    offscreenBase.width = BASE_W;
    offscreenBase.height = BASE_H;
    const baseCtx = offscreenBase.getContext('2d');
    if (!baseCtx) return;
    drawBaseLakesideScene(baseCtx, palette, baseFill);

    let baseImageData: ImageData | null = null;
    try {
      baseImageData = baseCtx.getImageData(0, 0, BASE_W, BASE_H);
    } catch {
      baseImageData = null;
    }

    const renderFullCanvas = () => {
      const w = Math.max(container.clientWidth || 1280, 320);
      const h = Math.max(container.clientHeight || 720, 360);
      const scale = computeLakesidePixelScale(w);
      const shift = Math.max(0, Math.ceil((w / scale - BASE_W) / 2));
      const anchor = typeof horizonAnchorY === 'number' && horizonAnchorY > 0
        ? horizonAnchorY
        : Math.round(h * 0.545);
      const head = Math.max(0, Math.ceil(anchor / scale - BASE_HORIZON_Y));

      const logicalW = BASE_W + 2 * shift;
      const logicalH = BASE_H + head;

      canvas.width = logicalW;
      canvas.height = logicalH;
      canvas.dataset.pixelScale = String(scale);
      canvas.style.width = `${logicalW * scale}px`;
      canvas.style.height = `${logicalH * scale}px`;
      canvas.style.left = `${Math.round((w - logicalW * scale) / 2)}px`;
      canvas.style.top = `${Math.round(anchor - (BASE_HORIZON_Y + head) * scale)}px`;

      const dot: DrawRectFn = (x, y, rw, rh, color) => {
        ctx!.fillStyle = color;
        ctx!.fillRect(Math.round(x), Math.round(y), rw, rh);
      };

      // Top sky fill + bottom base fill
      dot(0, 0, logicalW, logicalH, palette.sky[0]);
      dot(0, head + BASE_HORIZON_Y, logicalW, logicalH - (head + BASE_HORIZON_Y), baseFill);

      // Copy canonical center piece
      ctx!.drawImage(offscreenBase, shift, head);

      // Seamlessly extend left & right sides on ultrawide viewports
      if (shift > 0) {
        const rand = createSeededRandom(45639);
        for (const side of [-1, 1] as const) {
          const xAt = (i: number) => (side === 1 ? shift + BASE_W - 1 + i : shift - i);
          if (baseImageData) {
            for (let y = 0; y < 165; y += 1) {
              const edgeX = side === 1 ? BASE_W - 1 : 0;
              const idx = 4 * (BASE_W * y + edgeX);
              const r = baseImageData.data[idx]!;
              const g = baseImageData.data[idx + 1]!;
              const b = baseImageData.data[idx + 2]!;
              dot(xAt(side === 1 ? 1 : shift), head + y, shift, 1, `rgb(${r},${g},${b})`);
            }
          }
          for (let i = 1; i <= shift; i += 1) {
            const x = xAt(i);
            const y = head + 110 + Math.round(8 * Math.sin(i * 0.053) + rand() * 2);
            const bottom = head + 154 + Math.round(Math.sin(i * 0.07) * 3);
            dot(x, y, 1, 162 + head - y, palette.nearPeak);
            dot(x, y + 11, 1, 157 + head - y, palette.shoreFarLeft);
            dot(x, head + 144, 1, 20, palette.sideTreeInk);
            dot(x, bottom, 1, logicalH - bottom, baseFill);
            paintSoftBank(x, bottom, palette.bankTints, dot);
            dot(x, bottom, 1, 1 + Math.round(3 * rand()), palette.edge);
            if (rand() < 0.31) {
              dot(x, bottom + 5 + Math.round(3 * rand()), 1, 1, palette.isDark ? palette.edge : palette.green);
            }
            if (i % 7 === 0) {
              const tall = Math.round(18 + rand() * 43);
              for (let j = 0; j < tall; j += 1) {
                const tw = Math.floor((j * 0.23 + 1) * (0.66 + 0.08 * (j % 5)));
                dot(x - tw, bottom - tall + j, tw * 2 + 1, 1, palette.sideTreeInk);
              }
            }
          }
          if (palette.isDark) {
            const sideStars = Math.floor(((head + 100) * shift) / 450);
            for (let i = 0; i < sideStars; i += 1) {
              dot(
                xAt(1 + Math.floor(rand() * shift)),
                rand() * (head + 90),
                1,
                1,
                rand() > 0.54 ? '#506786' : '#a6c2db',
              );
            }
          }
        }
      }

      // Extended top sky stars on tall screens (dark mode)
      if (palette.isDark && head > 0) {
        const randTop = createSeededRandom(91377);
        const topStars = Math.floor((BASE_W * head) / 410);
        for (let i = 0; i < topStars; i += 1) {
          dot(shift + randTop() * (BASE_W - 1), randTop() * head, 1, 1, '#506786');
        }
      }

      // Cache rendered static frame for ultra-cheap stepped ambient twinkle
      const cached = document.createElement('canvas');
      cached.width = logicalW;
      cached.height = logicalH;
      const cachedCtx = cached.getContext('2d');
      cachedCtx?.drawImage(canvas, 0, 0);
      staticSnapshotRef.current = { canvas: cached, shift, head, palette };
    };

    renderFullCanvas();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        renderFullCanvas();
      });
      ro.observe(container);
    }

    let ambientTimer: ReturnType<typeof setInterval> | null = null;
    let ambientFrame = 0;
    if (!reducedMotion) {
      ambientTimer = setInterval(() => {
        const snap = staticSnapshotRef.current;
        if (!snap || !ctx) return;
        ambientFrame += 1;
        ctx.drawImage(snap.canvas, 0, 0);
        drawAmbientOverlay(ctx, snap.palette, snap.shift, snap.head, ambientFrame);
      }, AMBIENT_STEP_INTERVAL_MS);
    }

    return () => {
      ro?.disconnect();
      if (ambientTimer) clearInterval(ambientTimer);
      staticSnapshotRef.current = null;
    };
  }, [containerRef, horizonAnchorY, isDarkMode, reducedMotion]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-testid="lakeside-home-canvas"
      data-theme={isDarkMode ? 'dark' : 'light'}
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      className="pointer-events-none absolute select-none"
      style={{ imageRendering: 'pixelated' }}
    />
  );
});

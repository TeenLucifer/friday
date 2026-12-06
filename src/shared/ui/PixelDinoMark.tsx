// Crisp 16x16 pixel-art Poké Ball paths (shared between monochrome empty-state watermarks and full-color brand icons).
export const POKEBALL_OUTLINE_PATH =
  'M5 0h6v1H5zM3 1h2v1H3zM11 1h2v1h-2zM2 2h1v1H2zM13 2h1v1h-1z'
  + 'M1 3h1v2H1zM14 3h1v2h-1zM0 5h1v6H0zM15 5h1v6h-1z'
  + 'M1 11h1v2H1zM14 11h1v2h-1zM2 13h1v1H2zM13 13h1v1h-1z'
  + 'M3 14h2v1H3zM11 14h2v1h-2zM5 15h6v1H5z';
export const POKEBALL_UPPER_PATH = 'M5 1h6v1H5zM3 2h10v1H3zM2 3h12v2H2zM1 5h14v2H1z';
export const POKEBALL_HIGHLIGHT_PATH = 'M6 1h3v1H6zM7 2h2v1H7z';
export const POKEBALL_GLINT_PATH = 'M4 2h2v1H4zM3 3h2v1H3zM3 4h1v1H3z';
export const POKEBALL_BELT_PATH = 'M1 7h14v2H1zM6 6h4v4H6z';
export const POKEBALL_LOWER_PATH = 'M1 9h14v2H1zM2 11h12v2H2zM3 13h10v1H3zM5 14h6v1H5z';
export const POKEBALL_LOWER_SHADE_PATH = 'M13 11h1v1h-1zM12 12h2v1h-2zM9 13h4v1H9zM5 14h6v1H5z';

// Monochrome silhouette path (outer ring + horizontal belt + hollow center button ring) for subtle empty-state watermarks.
export const POKEBALL_MONO_PATH =
  `${POKEBALL_OUTLINE_PATH}M1 7h5v2H1zM10 7h5v2h-5zM6 6h4v1H6zM6 9h4v1H6zM6 7h1v2H6zM9 7h1v2H9z`;

/** Backwards-compatible export alias retained for existing brand consumers. */
export const DINO_PIXEL_PATH = POKEBALL_MONO_PATH;

export type PixelPokeBallBrandMarkProps = {
  className?: string;
  /** `mono` renders a subtle `currentColor` silhouette for empty states; `color` renders the classic red-white pixel Poké Ball. */
  variant?: 'mono' | 'color';
};

/** Reusable 16x16 crisp pixel-art Poké Ball brand mark (`mono` watermark or classic red-white `color`). */
export function PixelPokeBallBrandMark({
  className = 'h-7 w-7 text-muted-foreground/30',
  variant = 'mono',
}: PixelPokeBallBrandMarkProps) {
  if (variant === 'color') {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        shapeRendering="crispEdges"
        aria-hidden="true"
        data-testid="pixel-dino-mark"
        data-brand-variant="color"
        className={className}
      >
        <path d={POKEBALL_UPPER_PATH} fill="#dc2626" />
        <path d={POKEBALL_HIGHLIGHT_PATH} fill="#ef4444" />
        <path d={POKEBALL_GLINT_PATH} fill="#fca5a5" />
        <path d={POKEBALL_LOWER_PATH} fill="#f8fafc" />
        <path d={POKEBALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
        <path d={POKEBALL_BELT_PATH} fill="#181826" />
        <rect x="7" y="7" width="2" height="2" fill="#ffffff" />
        <path d={POKEBALL_OUTLINE_PATH} fill="#1e1b2e" />
      </svg>
    );
  }

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-testid="pixel-dino-mark"
      data-brand-variant="mono"
      className={className}
    >
      <path d={POKEBALL_MONO_PATH} fill="currentColor" />
    </svg>
  );
}

/** Backwards-compatible alias of `PixelPokeBallBrandMark` preserving all existing empty-state imports and `data-testid`. */
export const PixelDinoMark = PixelPokeBallBrandMark;

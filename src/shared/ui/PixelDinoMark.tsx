// Exact 8-bit pixel dinosaur matrix (Concept 1, 1.8u cells on 0..34.2 x 0..37.8).
export const DINO_PIXEL_PATH =
  'M18 0h14.4v1.8h-14.4zM16.2 1.8h18v1.8h-18zM16.2 3.6h3.6v1.8h-3.6zM21.6 3.6h12.6v1.8h-12.6z'
  + 'M16.2 5.4h18v1.8h-18zM16.2 7.2h18v1.8h-18zM16.2 9h9v1.8h-9zM16.2 10.8h16.2v1.8h-16.2z'
  + 'M0 12.6h1.8v1.8h-1.8zM14.4 12.6h10.8v1.8h-10.8zM0 14.4h1.8v1.8h-1.8zM12.6 14.4h14.4v1.8h-14.4z'
  + 'M0 16.2h3.6v1.8h-3.6zM10.8 16.2h19.8v1.8h-19.8zM0 18h5.4v1.8h-5.4zM9 18h18v1.8h-18z'
  + 'M28.8 18h1.8v1.8h-1.8zM0 19.8h27v1.8h-27zM0 21.6h27v1.8h-27zM1.8 23.4h23.4v1.8h-23.4z'
  + 'M3.6 25.2h19.8v1.8h-19.8zM5.4 27h16.2v1.8h-16.2zM7.2 28.8h12.6v1.8h-12.6zM9 30.6h3.6v1.8h-3.6z'
  + 'M16.2 30.6h3.6v1.8h-3.6zM9 32.4h3.6v1.8h-3.6zM18 32.4h1.8v1.8h-1.8zM9 34.2h1.8v1.8h-1.8z'
  + 'M18 34.2h1.8v1.8h-1.8zM9 36h3.6v1.8h-3.6zM18 36h3.6v1.8h-3.6z';

type PixelDinoMarkProps = {
  className?: string;
};

/** Reusable 8-bit pixel dinosaur silhouette mark for empty states and brand accents. */
export function PixelDinoMark({ className = 'h-7 w-auto text-muted-foreground/30' }: PixelDinoMarkProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 36 38"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-testid="pixel-dino-mark"
      className={className}
    >
      <path d={DINO_PIXEL_PATH} fill="currentColor" />
    </svg>
  );
}

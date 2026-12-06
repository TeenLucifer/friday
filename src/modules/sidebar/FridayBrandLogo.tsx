import { DINO_PIXEL_PATH, PixelDinoMark } from '@/shared/ui';

export { PixelDinoMark };

type FridayBrandLogoProps = {
  className?: string;
};

// Exact 5x7 8-bit pixel wordmark "FRIDAY" (3u cells, x=48..160.5, y=7..28).
const FRIDAY_WORDMARK_PATH =
  'M48 7h15v3h-15zM67.5 7h12v3h-12zM87 7h15v3h-15zM106.5 7h12v3h-12zM129 7h9v3h-9z'
  + 'M145.5 7h3v3h-3zM157.5 7h3v3h-3zM48 10h3v3h-3zM67.5 10h3v3h-3zM79.5 10h3v3h-3z'
  + 'M93 10h3v3h-3zM106.5 10h3v3h-3zM118.5 10h3v3h-3zM126 10h3v3h-3zM138 10h3v3h-3z'
  + 'M145.5 10h3v3h-3zM157.5 10h3v3h-3zM48 13h3v3h-3zM67.5 13h3v3h-3zM79.5 13h3v3h-3z'
  + 'M93 13h3v3h-3zM106.5 13h3v3h-3zM118.5 13h3v3h-3zM126 13h3v3h-3zM138 13h3v3h-3z'
  + 'M148.5 13h3v3h-3zM154.5 13h3v3h-3zM48 16h12v3h-12zM67.5 16h12v3h-12zM93 16h3v3h-3z'
  + 'M106.5 16h3v3h-3zM118.5 16h3v3h-3zM126 16h15v3h-15zM151.5 16h3v3h-3zM48 19h3v3h-3z'
  + 'M67.5 19h3v3h-3zM76.5 19h3v3h-3zM93 19h3v3h-3zM106.5 19h3v3h-3zM118.5 19h3v3h-3z'
  + 'M126 19h3v3h-3zM138 19h3v3h-3zM151.5 19h3v3h-3zM48 22h3v3h-3zM67.5 22h3v3h-3z'
  + 'M79.5 22h3v3h-3zM93 22h3v3h-3zM106.5 22h3v3h-3zM118.5 22h3v3h-3zM126 22h3v3h-3z'
  + 'M138 22h3v3h-3zM151.5 22h3v3h-3zM48 25h3v3h-3zM67.5 25h3v3h-3zM79.5 25h3v3h-3z'
  + 'M87 25h15v3h-15zM106.5 25h12v3h-12zM126 25h3v3h-3zM138 25h3v3h-3zM151.5 25h3v3h-3z';

/** Concept 1 crisp 8-bit pixel dinosaur + FRIDAY wordmark with emerald online pixel dot for SidebarHeader. */
export default function FridayBrandLogo({ className = 'h-5 w-auto shrink-0 text-foreground' }: FridayBrandLogoProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 174 38"
      role="img"
      aria-label="FRIDAY"
      shapeRendering="crispEdges"
      className={className}
    >
      <path d={DINO_PIXEL_PATH} fill="currentColor" />
      <path d={FRIDAY_WORDMARK_PATH} fill="currentColor" />
      <rect
        x="168"
        y="4"
        width="6"
        height="6"
        data-testid="friday-online-dot"
        className="fill-[#16A34A] dark:fill-[#34D399]"
      />
    </svg>
  );
}

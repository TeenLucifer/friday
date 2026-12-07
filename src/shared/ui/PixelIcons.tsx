import type { SVGProps } from 'react';

import {
  POKEBALL_BELT_PATH,
  POKEBALL_GLINT_PATH,
  POKEBALL_HIGHLIGHT_PATH,
  POKEBALL_LOWER_PATH,
  POKEBALL_LOWER_SHADE_PATH,
  POKEBALL_OUTLINE_PATH,
  POKEBALL_UPPER_PATH,
} from '@/shared/ui/PixelDinoMark';

export type PixelIconProps = Omit<SVGProps<SVGSVGElement>, 'viewBox' | 'shapeRendering' | 'fill'>;

function createPixelIcon(name: string, path: string) {
  function PixelIcon({ className = 'h-3.5 w-3.5', ...rest }: PixelIconProps) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        shapeRendering="crispEdges"
        fill="currentColor"
        aria-hidden="true"
        data-pixel-icon={name}
        className={className}
        {...rest}
      >
        <path d={path} />
      </svg>
    );
  }
  PixelIcon.displayName = `PixelIcon(${name})`;
  return PixelIcon;
}

/** 16x16 slender 1px pixel speech bubble (Chat). */
export const PixelChatIcon = createPixelIcon(
  'chat',
  'M2 2h12v1H2zM1 3h1v8H1zM14 3h1v8h-1zM2 11h3v1H2zM8 11h6v1H8z'
  + 'M4 12h1v2H4zM5 13h1v1H5zM6 12h1v1H6zM7 11h1v1H7z'
  + 'M4 6h2v1H4zM7 6h2v1H7zM10 6h2v1h-2z',
);

/** 16x16 slender 1px pixel checklist (Tasks). */
export const PixelTaskIcon = createPixelIcon(
  'task',
  'M2 3h2v2H2zM6 3.5h8v1H6zM2 7h2v2H2zM6 7.5h8v1H6zM2 11h2v2H2zM6 11.5h6v1H6z',
);

/** 16x16 slender 1px pixel magnifying glass (Search). */
export const PixelSearchIcon = createPixelIcon(
  'search',
  'M5 2h4v1H5zM3 3h2v1H3zM9 3h2v1H9zM2 4h1v4H2zM11 4h1v4h-1z'
  + 'M3 8h2v1H3zM9 8h2v1H9zM5 9h4v1H5z'
  + 'M10 10h1v1h-1zM11 11h1v1h-1zM12 12h1v1h-1zM13 13h1v1h-1z',
);

/** 16x16 slender 1px pixel 3-column Kanban board. */
export const PixelKanbanIcon = createPixelIcon(
  'kanban',
  'M1 2h14v1H1zM1 13h14v1H1zM1 3h1v10H1zM14 3h1v10h-1z'
  + 'M3 4h2v7H3zM7 4h2v5H7zM11 4h2v8h-2z',
);

/** 16x16 slender 1px pixel plus (+). */
export const PixelPlusIcon = createPixelIcon(
  'plus',
  'M7 3h1v10H7zM3 7h10v1H3z',
);

/** 16x16 slender 1px pixel terminal prompt (>_). */
export const PixelTerminalIcon = createPixelIcon(
  'terminal',
  'M2 4h1v1H2zM3 5h1v1H3zM4 6h1v1H4zM5 7h1v2H5zM4 9h1v1H4zM3 10h1v1H3zM2 11h1v1H2z'
  + 'M8 11h6v1H8z',
);

/** 16x16 slender 1px pixel double left chevron («). */
export const PixelChevronsLeftIcon = createPixelIcon(
  'chevrons-left',
  'M7 4h1v1H7zM6 5h1v1H6zM5 6h1v1H5zM4 7h1v2H4zM5 9h1v1H5zM6 10h1v1H6zM7 11h1v1H7z'
  + 'M11 4h1v1h-1zM10 5h1v1h-1zM9 6h1v1H9zM8 7h1v2H8zM9 9h1v1H9zM10 10h1v1h-1zM11 11h1v1h-1z',
);

/** 16x16 slender 1px pixel double right chevron (»). */
export const PixelChevronsRightIcon = createPixelIcon(
  'chevrons-right',
  'M4 4h1v1H4zM5 5h1v1H5zM6 6h1v1H6zM7 7h1v2H7zM6 9h1v1H6zM5 10h1v1H5zM4 11h1v1H4z'
  + 'M8 4h1v1H8zM9 5h1v1H9zM10 6h1v1h-1zM11 7h1v2h-1zM10 9h1v1h-1zM9 10h1v1H9zM8 11h1v1H8z',
);

/** 16x16 slender 1px pixel image frame (Image upload). */
export const PixelImageIcon = createPixelIcon(
  'image',
  'M2 2h12v1H2zM2 13h12v1H2zM1 3h1v10H1zM14 3h1v10h-1z'
  + 'M4 5h2v2H4zM4 11h1v-1h1V9h1v1h1v1h1V9h1V8h1v1h1v2H4z',
);

/** 16x16 slender 1px pixel @ mention glyph. */
export const PixelAtIcon = createPixelIcon(
  'at',
  'M5 2h6v1H5zM3 3h2v1H3zM11 3h2v1h-2zM2 4h1v8H2zM13 4h1v6h-1z'
  + 'M3 12h2v1H3zM5 13h7v1H5zM10 10h3v1h-3z'
  + 'M6 5h4v1H6zM5 6h1v4H5zM10 6h1v4h-1zM6 10h3v1H6z',
);

/** 16x16 slender 1px pixel send arrow / paper plane. */
export const PixelSendIcon = createPixelIcon(
  'send',
  'M2 2h2v1H2zM4 3h3v1H4zM7 4h3v1H7zM10 5h3v1h-3zM13 6h1v1h-1zM14 7h1v2h-1z'
  + 'M13 9h1v1h-1zM10 10h3v1h-3zM7 11h3v1H7zM4 12h3v1H4zM2 13h2v1H2z'
  + 'M2 3h1v4H2zM3 7h8v1H3zM2 8h1v5H2z',
);

/** 16x16 slender 1px pixel close cross (×). */
export const PixelCloseIcon = createPixelIcon(
  'close',
  'M3 3h1v1H3zM4 4h1v1H4zM5 5h1v1H5zM6 6h1v1H6zM7 7h2v2H7z'
  + 'M9 6h1v1H9zM10 5h1v1h-1zM11 4h1v1h-1zM12 3h1v1h-1z'
  + 'M6 9h1v1H6zM5 10h1v1H5zM4 11h1v1H4zM3 12h1v1H3z'
  + 'M9 9h1v1H9zM10 10h1v1h-1zM11 11h1v1h-1zM12 12h1v1h-1z',
);

/** 16x16 slender 1px pixel pushpin (Pin). */
export const PixelPinIcon = createPixelIcon(
  'pin',
  'M5 2h6v1H5zM6 3h1v4H6zM9 3h1v4H9zM4 7h8v1H4zM4 8h8v1H4zM7 9h2v4H7zM7 13h1v2H7z',
);

/** 16x16 slender 1px pixel unpin (Pin with diagonal slash). */
export const PixelPinOffIcon = createPixelIcon(
  'pin-off',
  'M6 2h5v1H6zM9 3h1v4H9zM8 7h4v1H8zM4 8h4v1H4zM7 9h2v4H7zM7 13h1v2H7z'
  + 'M2 2h1v1H2zM3 3h1v1H3zM4 4h1v1H4zM5 5h1v1H5zM6 6h1v1H6zM7 7h1v1H7z'
  + 'M8 8h1v1H8zM9 9h1v1H9zM10 10h1v1h-1zM11 11h1v1h-1zM12 12h1v1h-1zM13 13h1v1h-1z',
);

/** 16x16 slender 1px pixel folder (Directory). */
export const PixelFolderIcon = createPixelIcon(
  'folder',
  'M2 3h4v1H2zM6 4h1v1H6zM7 5h7v1H7zM1 4h1v9H1zM14 6h1v7h-1zM2 13h12v1H2z',
);

/** 16x16 slender 1px pixel team / dual users silhouette (Agents / Team). */
export const PixelUsersIcon = createPixelIcon(
  'users',
  'M4 2h3v1H4zM3 3h1v3H3zM7 3h1v3H7zM4 6h3v1H4z'
  + 'M2 8h7v1H2zM1 9h1v4H1zM9 9h1v4H9zM2 13h7v1H2z'
  + 'M10 3h3v1h-3zM13 4h1v2h-1zM10 6h3v1h-3z'
  + 'M11 8h3v1h-3zM14 9h1v4h-1zM11 13h3v1h-3z',
);

/** 16x16 slender 1px pixel handheld Pokédex silhouette (Pokédex). */
export const PixelPokedexIcon = createPixelIcon(
  'pokedex',
  'M3 1h10v1H3zM2 2h1v12H2zM13 2h1v12h-1zM3 14h10v1H3z'
  + 'M4 3h2v2H4zM8 3h1v1H8zM10 3h1v1h-1z'
  + 'M4 6h8v1H4zM4 7h1v3H4zM11 7h1v3h-1zM4 10h8v1H4z'
  + 'M4 12h2v1H4zM9 12h3v1H9z',
);

/** 16x16 slender 1px pixel energy/quota gauge (Quota). */
export const PixelQuotaIcon = createPixelIcon(
  'quota',
  'M2 4h10v1H2zM2 11h10v1H2zM1 5h1v6H1zM12 5h1v6h-1zM13 6h1v4h-1zM14 7h1v2h-1z'
  + 'M3 6h2v4H3zM6 6h2v4H6zM9 6h2v4H9z',
);

/** Crisp 16x16 pixel-art red-white Poké Ball emblem representing a workbench machine node. */
export function PixelPokeBallIcon({ className = 'h-3.5 w-3.5 shrink-0' }: PixelIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-pixel-icon="pokeball"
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

/** Nothing OS style 2x2 clockwise-chasing pixel matrix indicator for active/loading states. */
export function PixelBusyMatrix({ className = 'h-2.5 w-2.5 shrink-0' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 6 6"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-pixel-busy-matrix="true"
      className={className}
    >
      <rect x="0" y="0" width="2" height="2" className="friday-pixel-dot-0 fill-[#16A34A] dark:fill-[#34D399]" />
      <rect x="4" y="0" width="2" height="2" className="friday-pixel-dot-1 fill-[#16A34A] dark:fill-[#34D399]" />
      <rect x="4" y="4" width="2" height="2" className="friday-pixel-dot-2 fill-[#16A34A] dark:fill-[#34D399]" />
      <rect x="0" y="4" width="2" height="2" className="friday-pixel-dot-3 fill-[#16A34A] dark:fill-[#34D399]" />
    </svg>
  );
}
